// The guided login of one account slot (K-1779): `accounts.login` (control and a fresh passkey) answers a Session Pass,
// and the machine's account manager speaks JSON lines on stream 0 of that Session. stdout: `device_code`,
// `pkce_redirect`, `done` or `error`; stdin: `callback` (a pasted redirect or code) or `cancel`. A sign-in link opens
// only when it is https on an origin that the owner approved (`authOrigins`); any other link shows as a warning, never
// as a link. kitshn stores no code or token: the machine keeps the login.
import { isRecord } from "@kitshn/core/client";
import type { Card, SessionGrant } from "@kitshn/core/client";
import { useEffect, useRef, useState } from "react";
import { openSession, sessionKey } from "../lib/session.ts";
import { grantOf, lineSplitter } from "../lib/stream.ts";
import { useAskedRead, type Asked } from "../lib/asked-read.ts";
import type { PluginOpResult } from "../lib/op.ts";
import { PluginOpRefused } from "../lib/plugin-op.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Tag } from "../primitives/Tag.tsx";
import type { AccountSlot, AccountsSource, LoginTransport } from "./AccountsPanel.tsx";
import "./accounts.css";

/** One stdout line of the account manager on stream 0. */
export type LoginMessage =
  | {
      readonly kind: "device_code";
      readonly verificationUrl: string;
      readonly userCode: string;
      readonly expiresAt: number | null;
    }
  | {
      readonly kind: "pkce_redirect";
      readonly authUrl: string;
      readonly hint: string | null;
      readonly expiresAt: number | null;
    }
  | { readonly kind: "done" }
  | { readonly kind: "error"; readonly message: string };

/** One stdin line to the account manager. */
export type LoginInput = { readonly kind: "callback"; readonly value: string } | { readonly kind: "cancel" };

const time = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const text = (value: unknown, max: number) => (typeof value === "string" ? value.slice(0, max) : null);

/** A stdout line as a login message, or null for a line that is none (the manager may log other text). */
export function decodeLoginLine(line: string): LoginMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case "device_code": {
      const verificationUrl = text(value.verificationUrl, 2048);
      const userCode = text(value.userCode, 64);
      return verificationUrl === null || userCode === null
        ? null
        : { kind: "device_code", verificationUrl, userCode, expiresAt: time(value.expiresAt) };
    }
    case "pkce_redirect": {
      const authUrl = text(value.authUrl, 4096);
      return authUrl === null
        ? null
        : { kind: "pkce_redirect", authUrl, hint: text(value.hint, 300), expiresAt: time(value.expiresAt) };
    }
    case "done":
      return { kind: "done" };
    case "error":
      return { kind: "error", message: text(value.message, 300) ?? "The account manager reported an error." };
    default:
      return null;
  }
}

export type AuthLink =
  | { readonly ok: true; readonly href: string; readonly origin: string; readonly host: string }
  | { readonly ok: false; readonly reason: string };

/**
 * A sign-in link that the page may open: it parses, it is https with no credentials, and its exact origin is one that
 * the owner approved. Anything else (`javascript:`, `http:`, a look-alike host) is refused, so a compromised manager
 * cannot send the approver to a phishing page.
 */
export function authLink(raw: string, authOrigins: readonly string[]): AuthLink {
  if (!URL.canParse(raw)) return { ok: false, reason: "It is not a web address." };
  const url = new URL(raw);
  if (url.protocol !== "https:") return { ok: false, reason: `It is not an https link (${url.protocol}).` };
  if (url.username !== "" || url.password !== "")
    return { ok: false, reason: "It carries a user name or password." };
  if (!authOrigins.includes(url.origin))
    return {
      ok: false,
      reason:
        authOrigins.length === 0
          ? `This card approves no sign-in origin, so ${url.host} is not trusted.`
          : `${url.host} is not one of the sign-in origins that the owner approved (${authOrigins.map((origin) => new URL(origin).host).join(", ")}).`,
    };
  return { ok: true, href: url.href, origin: url.origin, host: url.hostname };
}

const httpLoginTransport: LoginTransport = {
  thumbprint: async () => (await sessionKey()).thumbprint,
  open: (grant, handlers, stdin) => openSession(grant, handlers, { stdin }),
};

/** A stdin that the page writes one JSON line at a time, until it closes. */
function stdinQueue() {
  const encoder = new TextEncoder();
  const pending: Uint8Array[] = [];
  let closed = false;
  let wake: (() => void) | null = null;
  const poke = () => {
    wake?.();
    wake = null;
  };
  const iterable: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = pending.shift();
        if (next !== undefined) yield next;
        else if (closed) return;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    },
  };
  return {
    iterable,
    send(input: LoginInput) {
      if (closed) return;
      pending.push(encoder.encode(`${JSON.stringify(input)}\n`));
      poke();
    },
    close() {
      closed = true;
      poke();
    },
  };
}

type Phase =
  | { readonly kind: "intro" }
  | { readonly kind: "starting" }
  | { readonly kind: "waiting" }
  | {
      readonly kind: "step";
      readonly message: Extract<LoginMessage, { kind: "device_code" | "pkce_redirect" }>;
    }
  | { readonly kind: "done" }
  | { readonly kind: "failed"; readonly text: string; readonly suggestLocal?: boolean }
  | { readonly kind: "cancelled" };

export interface AccountsLoginModalProps {
  readonly card: Card;
  readonly slot: AccountSlot;
  readonly machineName: string;
  readonly authOrigins: readonly string[];
  readonly source: AccountsSource;
  readonly onClose: () => void;
  /** Optional explicit override when an install is known to have no Session domain. */
  readonly zoneless?: boolean;
  readonly now?: () => number;
}

const until = (expiresAt: number | null, now: number) => {
  if (expiresAt === null) return null;
  const minutes = Math.round((expiresAt - now) / 60_000);
  return minutes <= 0 ? "It has expired: start again." : `It expires in ${minutes} min.`;
};

/** The link of a step, or the warning that replaces it. The exact host always shows in full. */
function SignInLink({ raw, origins, label }: { raw: string; origins: readonly string[]; label: string }) {
  const link = authLink(raw, origins);
  if (!link.ok)
    return (
      <div className="accounts-warning" role="alert">
        <strong>kitshn did not open this sign-in link.</strong>
        <p>{link.reason}</p>
        <p className="muted">
          The machine sent: <code className="mono clip">{raw.slice(0, 200)}</code>. Do not open it by hand
          unless you trust it, and ask the card owner to check its account manager.
        </p>
      </div>
    );
  return (
    <div className="accounts-link">
      <span className="label">Signs in at</span>
      <strong className="accounts-host mono">{link.host}</strong>
      <a className="btn primary" href={link.href} target="_blank" rel="noopener noreferrer">
        {label}
      </a>
    </div>
  );
}

export default function AccountsLoginModal({
  card,
  slot,
  machineName,
  authOrigins,
  source,
  onClose,
  zoneless = false,
  now = Date.now,
}: AccountsLoginModalProps) {
  const [phase, setPhase] = useState<Phase>({ kind: "intro" });
  const [callback, setCallback] = useState("");
  const session = useRef<{
    readonly stdin: ReturnType<typeof stdinQueue>;
    readonly close: () => void;
  } | null>(null);
  const aborted = useRef(false);
  const startSeq = useRef(0);
  const transport = source.transport ?? httpLoginTransport;

  const { asked, ask, reset } = useAskedRead();

  const stop = (cancel: boolean) => {
    aborted.current = true;
    reset();
    startSeq.current += 1;
    const open = session.current;
    session.current = null;
    if (open === null) return;
    if (cancel) open.stdin.send({ kind: "cancel" });
    open.stdin.close();
    // The cancel line leaves first; the close follows on the next turn.
    setTimeout(open.close, 0);
  };
  // Leaving the dialog cancels a login that is still running.
  useEffect(() => () => stop(true), []);

  const fail = (text: string, suggestLocal = false) =>
    setPhase({ kind: "failed", text, ...(suggestLocal ? { suggestLocal } : {}) });
  const refused = (result: PluginOpResult | null, error: unknown) => {
    if (result === null || result.ok) return fail(error instanceof Error ? error.message : String(error));
    if ("askId" in result) {
      // One approver, whose answer this page does not hear.
      const waits = "The login waits for an approval. Start again once someone approves the request.";
      return fail("identityRequest" in result && error instanceof Error ? error.message : waits);
    }
    const { code, message } = result.error;
    if (code === "passkey") return fail(`The login needs a fresh passkey. ${message}`);
    const noSession = /no custom domain|no zone|opens no remote|no domain|no session/i.test(message);
    fail(`kitshn refused the login: ${message}`, code === "not-found" || noSession);
  };

  const start = () => {
    aborted.current = false;
    const seq = (startSeq.current += 1);
    const mine = () => !aborted.current && seq === startSeq.current;
    setPhase({ kind: "starting" });
    let last: PluginOpResult | null = null;
    ask(
      async (call) => {
        last = null;
        const thumbprint = await transport.thumbprint();
        if (!mine()) throw new Error("The sign-in ended.");
        last = await source.login(card.id, slot.id, thumbprint, call);
        if (last.ok) return last.data;
        if ("askId" in last && "identityRequest" in last)
          throw new PluginOpRefused("", false, null, { askId: last.askId, combined: true });
        throw new Error("kitshn refused the login.");
      },
      (data) => mine() && connect(data, seq),
      (error) => mine() && refused(last, error),
    );
  };

  /** Everybody who had to say yes did, so the machine can start the sign-in in this window. */
  const connect = (data: unknown, seq: number) => {
    let grant: SessionGrant | null;
    try {
      grant = grantOf(data);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    if (grant === null) return fail("kitshn answered no Session for the login.");
    const stdin = stdinQueue();
    let finished = false;
    const lines = lineSplitter((line) => {
      if (aborted.current || seq !== startSeq.current) return;
      const message = decodeLoginLine(line);
      if (message === null) return;
      if (message.kind === "done") {
        finished = true;
        setPhase({ kind: "done" });
        stop(false);
      } else if (message.kind === "error") {
        finished = true;
        setPhase({ kind: "failed", text: message.message });
        stop(false);
      } else setPhase({ kind: "step", message });
    });
    const close = transport.open(
      grant,
      {
        onReady: () => {
          if (aborted.current || seq !== startSeq.current) return;
          setPhase((current) => (current.kind === "starting" ? { kind: "waiting" } : current));
        },
        onOutput: (channel, chunk) => {
          if (aborted.current || seq !== startSeq.current) return;
          if (channel === "stdout") lines.push(chunk);
        },
        onEnd: (end) => {
          if (aborted.current || seq !== startSeq.current) return;
          lines.flush();
          session.current = null;
          if (finished) return;
          setPhase((current) =>
            current.kind === "cancelled" || current.kind === "done"
              ? current
              : {
                  kind: "failed",
                  text:
                    end.kind === "closed"
                      ? end.text
                      : (end.error ??
                        `The account manager stopped (exit ${end.code ?? end.signal ?? "unknown"}) before the login finished.`),
                },
          );
        },
      },
      stdin.iterable,
    );
    if (aborted.current || seq !== startSeq.current) {
      stdin.send({ kind: "cancel" });
      stdin.close();
      setTimeout(close, 0);
      return;
    }
    session.current = { stdin, close };
  };

  const cancel = () => {
    stop(true);
    setPhase({ kind: "cancelled" });
  };
  const sendCallback = () => {
    const value = callback.trim();
    if (value === "" || session.current === null) return;
    session.current.stdin.send({ kind: "callback", value });
    setCallback("");
    setPhase({ kind: "waiting" });
  };
  const running = phase.kind === "starting" || phase.kind === "waiting" || phase.kind === "step";

  return (
    <Dialog
      open
      onClose={() => {
        if (running) cancel();
        onClose();
      }}
      className="accounts-login"
      heading={`Sign in · ${slot.label}`}
      footer={
        running ? (
          <Button onClick={cancel}>Cancel sign-in</Button>
        ) : (
          <>
            <Button onClick={onClose}>Close</Button>
            {!zoneless &&
              (phase.kind === "intro" || phase.kind === "failed" || phase.kind === "cancelled") && (
                <Button variant="primary" onClick={start}>
                  {phase.kind === "intro" ? "Continue with passkey" : "Start again"}
                  <span className="tag plain">🔑 Passkey</span>
                </Button>
              )}
          </>
        )
      }
    >
      <div className="accounts-login-body">
        <p className="accounts-disclosure">
          Signing in stores a local refresh token for this slot on <strong>{machineName}</strong>. kitshn
          relays the sign-in through its Session and stores no code or token.
        </p>
        <p className="muted">
          <Tag tone="plain">{slot.provider}</Tag> {slot.label} on {card.name || card.id}
        </p>
        {zoneless ? (
          <div className="accounts-cli">
            <p>
              This kitshn runs on <code>workers.dev</code> with no domain of its own, so this page cannot open
              a browser Session to {machineName}.
            </p>
            <p className="muted">
              Sign in directly on <strong>{machineName}</strong> using the local CLI of this account manager
              for slot <code className="mono">{slot.id}</code>, or attach a custom domain to kitshn to use
              guided remote login.
            </p>
          </div>
        ) : (
          <LoginStep
            phase={phase}
            asked={asked}
            slotId={slot.id}
            machineName={machineName}
            authOrigins={authOrigins}
            now={now()}
            callback={callback}
            onCallback={setCallback}
            onSend={sendCallback}
            onShow={start}
          />
        )}
      </div>
    </Dialog>
  );
}

function LoginStep(props: {
  readonly phase: Phase;
  readonly asked: Asked;
  readonly slotId: string;
  readonly machineName: string;
  readonly authOrigins: readonly string[];
  readonly now: number;
  readonly callback: string;
  readonly onCallback: (value: string) => void;
  readonly onSend: () => void;
  readonly onShow: () => void;
}) {
  const { phase, asked, slotId, machineName, authOrigins, now } = props;
  if (asked.at === "waits")
    return (
      <div className="accounts-step">
        <p role="status">{asked.text}</p>
        <p className="muted">
          {asked.byHand
            ? "Keep this window open. You choose the account after that."
            : "Keep this window open. The sign-in goes on here by itself after the last approval, and you choose the account then."}
        </p>
        {asked.byHand && (
          <Button size="sm" variant="primary" onClick={props.onShow}>
            Show
          </Button>
        )}
        <a className="btn sm" href={asked.link} target="_blank" rel="noreferrer">
          See the request
        </a>
      </div>
    );
  switch (phase.kind) {
    case "intro":
      return (
        <p>
          Continue with your passkey. {machineName} then shows a sign-in link here, and you finish the sign-in
          with the provider in a new tab.
        </p>
      );
    case "starting":
      return <p role="status">Asking kitshn for a Session…</p>;
    case "waiting":
      return <p role="status">Waiting for {machineName}…</p>;
    case "done":
      return (
        <p role="status" className="accounts-done">
          Signed in. {machineName} keeps the login for this slot.
        </p>
      );
    case "cancelled":
      return <p role="status">Sign-in cancelled. Nothing changed on {machineName}.</p>;
    case "failed":
      return (
        <>
          <p className="matrix-alert" role="alert">
            {phase.text}
          </p>
          {phase.suggestLocal && (
            <p className="muted">
              Sign in directly on <strong>{machineName}</strong> using the local CLI of this account manager
              for slot <code className="mono">{slotId}</code>, or attach a custom domain to kitshn to use
              guided remote login.
            </p>
          )}
        </>
      );
    case "step": {
      const message = phase.message;
      if (message.kind === "device_code")
        return (
          <div className="accounts-step">
            <SignInLink raw={message.verificationUrl} origins={authOrigins} label="Open the sign-in page" />
            <span className="label">Enter this code there</span>
            <span className="address">
              <code className="mono accounts-code">{message.userCode}</code>
              <CopyButton text={message.userCode} label="Copy the code" />
            </span>
            <p className="muted" role="status">
              {until(message.expiresAt, now) ?? ""} This dialog moves on when {machineName} sees the sign-in.
            </p>
          </div>
        );
      return (
        <div className="accounts-step">
          <SignInLink raw={message.authUrl} origins={authOrigins} label="Open the sign-in page" />
          {message.hint !== null && (
            <p className="muted">
              Note from {machineName}: {message.hint}
            </p>
          )}
          <div className="accounts-note" role="note">
            <strong>Then the provider sends you to a localhost address.</strong> It goes to a fixed port on
            the computer you browse from. If that computer runs the same account manager, the redirect can
            reach it instead of {machineName}. If the page does not load, or says so, copy its whole address
            from the address bar and paste it here.
          </div>
          <form
            className="accounts-callback"
            aria-label="Paste the redirect"
            onSubmit={(event) => {
              event.preventDefault();
              props.onSend();
            }}
          >
            <Field
              label="Redirect address or code"
              className="mono"
              value={props.callback}
              placeholder="http://localhost:…/callback?code=…"
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => props.onCallback(event.currentTarget.value)}
            />
            <Button type="submit" size="sm" disabled={props.callback.trim() === ""}>
              Send to {machineName}
            </Button>
          </form>
          <p className="muted">{until(message.expiresAt, now)}</p>
        </div>
      );
    }
  }
}
