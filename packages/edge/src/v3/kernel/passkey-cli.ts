// The CLI passkey login (section 2.2). `cloudflared access login` cannot fetch a token of the `kitshn passkey` app: that
// app covers only `/op/passkey`, and the Access token transfer of the CLI runs at the host root. So `kitshn login
// --passkey` starts a handoff with its plain login, the person approves it on `/op/passkey/cli` behind the passkey app,
// and the CLI polls with its plain login until it gets the passkey token of that approval.
import { ACCESS_LOGOUT_PATH, MAX_SMALL_BODY_BYTES } from "@kitshn/core/client";
import { limitedRequest } from "../shared/read-limited.ts";
import { base64url } from "@kitshn/core/client";
import type { OpError, Verifier } from "@kitshn/core";
import { Option, Schema } from "effect";
import { ACCESS_JWT_HEADER } from "../plugins/cf-access.ts";
import { sha256Hex } from "./asks.ts";
import { escapeHtml } from "@kitshn/core/publish";
import { PASSKEY_CLI_API_PATH, PASSKEY_CLI_PATH, PASSKEY_CLI_POLL_PATH } from "./router.ts";

/**
 * A pending handoff lives in the `secrets` table, which never leaves the Durable Object, under the hash of its id. It
 * is not sealed: it lasts 5 minutes at most, its passkey token at most 2 minutes more, and the poll that takes the
 * token deletes the row.
 */
const KEY_PREFIX = "passkey-cli:";
const HANDOFF_MS = 5 * 60_000;
const APPROVED_MS = 2 * 60_000;
/** The open handoffs of one person; a new one evicts the oldest past this. */
const PER_PERSON = 10;
/** 32 letters, so `byte % 32` picks each one evenly; no 0/O or 1/I to misread. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const Handoff = Schema.Struct({
  email: Schema.String,
  userCode: Schema.String,
  pollHash: Schema.String,
  /** The hash of the form token of the last confirmation page; the plain token is only in that page. */
  csrfHash: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
  /** The passkey Access token, once the person approved. */
  token: Schema.NullOr(Schema.String),
});
type Handoff = typeof Handoff.Type;
const decodeHandoff = Schema.decodeUnknownOption(Schema.fromJsonString(Handoff));
const PollBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String, pollToken: Schema.String })),
);

export const isPasskeyCliPath = (path: string) =>
  path === PASSKEY_CLI_PATH || path === PASSKEY_CLI_API_PATH || path === PASSKEY_CLI_POLL_PATH;

const randomText = (bytes: number) => base64url(crypto.getRandomValues(new Uint8Array(bytes)));
const newUserCode = () => {
  const letters = [...crypto.getRandomValues(new Uint8Array(8))].map(
    (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length],
  );
  return `${letters.slice(0, 4).join("")}-${letters.slice(4).join("")}`;
};
const keyOf = async (id: string) => `${KEY_PREFIX}${await sha256Hex(id)}`;

const encoder = new TextEncoder();
/** Compares two hashes in constant time. */
const sameHash = (hash: string, stored: string | null) => {
  if (stored === null) return false;
  const left = encoder.encode(hash);
  const right = encoder.encode(stored);
  return left.byteLength === right.byteLength && crypto.subtle.timingSafeEqual(left, right);
};

/** Deletes the handoffs that expired. The alarm and every handoff route call it. */
export function sweepPasskeyCli(sql: SqlStorage, now: number): void {
  // `name LIKE ?` and `json_valid(value)` keep `json_extract` away from the sealed non-JSON kernel secret rows.
  sql.exec(
    "DELETE FROM secrets WHERE name LIKE ? AND json_valid(value) AND json_extract(value, '$.expiresAt') <= ?",
    `${KEY_PREFIX}%`,
    now,
  );
}

/** The soonest expiry of any stored CLI passkey handoff, for `scheduleAlarm`. */
export function nextPasskeyCliExpiry(sql: SqlStorage): number | null {
  const row = sql
    .exec<{ at: number | null }>(
      "SELECT min(json_extract(value, '$.expiresAt')) AS at FROM secrets WHERE name LIKE ? AND json_valid(value)",
      `${KEY_PREFIX}%`,
    )
    .toArray()[0];
  return row?.at ?? null;
}

const readHandoff = (sql: SqlStorage, key: string): Handoff | null => {
  const row = sql.exec<{ value: string }>("SELECT value FROM secrets WHERE name = ?", key).toArray()[0];
  return row === undefined ? null : Option.getOrNull(decodeHandoff(row.value));
};
const writeHandoff = (sql: SqlStorage, key: string, handoff: Handoff) =>
  sql.exec(
    "INSERT INTO secrets (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
    key,
    JSON.stringify(handoff),
  );
const deleteHandoff = (sql: SqlStorage, key: string) => sql.exec("DELETE FROM secrets WHERE name = ?", key);

export interface PasskeyCliContext {
  readonly storage: DurableObjectStorage;
  readonly caller: { readonly verifier: Verifier; readonly externalId: string; readonly passkey: boolean };
  readonly now: number;
}

/** Serves one of the three handoff paths (`isPasskeyCliPath`). */
export async function passkeyCliRoute(request: Request, context: PasskeyCliContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === PASSKEY_CLI_PATH) return confirm(request, url, context);
  if (request.method !== "POST") return json(405, failure("invalid", "Send this route with POST."));
  if (context.caller.verifier !== "person")
    return json(403, failure("refused", "Only a person logs in with a passkey."));
  return url.pathname === PASSKEY_CLI_API_PATH ? start(url, context) : poll(request, context);
}

// ── the CLI side, behind the plain login ─────────────────────────────────────

async function start(url: URL, { storage, caller, now }: PasskeyCliContext): Promise<Response> {
  const id = randomText(24);
  const pollToken = randomText(32);
  const handoff: Handoff = {
    email: caller.externalId,
    userCode: newUserCode(),
    pollHash: await sha256Hex(pollToken),
    csrfHash: null,
    createdAt: now,
    expiresAt: now + HANDOFF_MS,
    token: null,
  };
  const key = await keyOf(id);
  storage.transactionSync(() => {
    const sql = storage.sql;
    sweepPasskeyCli(sql, now);
    const open = sql
      .exec<{ name: string }>(
        "SELECT name FROM secrets WHERE name LIKE ? AND json_valid(value) AND json_extract(value, '$.email') = ? ORDER BY json_extract(value, '$.createdAt')",
        `${KEY_PREFIX}%`,
        caller.externalId,
      )
      .toArray();
    for (const row of open.slice(0, Math.max(0, open.length - PER_PERSON + 1))) deleteHandoff(sql, row.name);
    writeHandoff(sql, key, handoff);
  });
  return json(201, {
    ok: true,
    data: {
      id,
      pollToken,
      userCode: handoff.userCode,
      url: `${url.origin}${PASSKEY_CLI_PATH}?code=${encodeURIComponent(id)}`,
      expiresAt: handoff.expiresAt,
    },
  });
}

async function poll(request: Request, { storage, caller, now }: PasskeyCliContext): Promise<Response> {
  const small = await limitedRequest(request, MAX_SMALL_BODY_BYTES);
  const body = PollBody((await small?.text()) ?? "");
  if (Option.isNone(body)) return json(400, failure("invalid", "Send { id, pollToken } as JSON."));
  const key = await keyOf(body.value.id);
  const pollHash = await sha256Hex(body.value.pollToken);
  const found = storage.transactionSync(() => {
    const sql = storage.sql;
    sweepPasskeyCli(sql, now);
    const handoff = readHandoff(sql, key);
    if (handoff === null || handoff.email !== caller.externalId || !sameHash(pollHash, handoff.pollHash))
      return null;
    // The token goes out once.
    if (handoff.token !== null) deleteHandoff(sql, key);
    return handoff;
  });
  if (found === null) return json(404, failure("not-found", "Passkey login expired or unknown."));
  return json(200, {
    ok: true,
    data:
      found.token === null
        ? { status: "pending", expiresAt: found.expiresAt }
        : { status: "approved", token: found.token },
  });
}

// ── the browser side, behind the passkey app ─────────────────────────────────

type Refusal = "unknown" | "approved" | "other-person" | "stale-form";

const REFUSALS: Record<Refusal, { readonly status: number; readonly title: string; readonly text: string }> =
  {
    unknown: {
      status: 404,
      title: "This CLI login is unknown or expired",
      text: "Run kitshn login --passkey again for a new link.",
    },
    approved: {
      status: 410,
      title: "This CLI login is already approved",
      text: "Return to your terminal.",
    },
    "other-person": {
      status: 403,
      title: "This CLI login belongs to another account",
      text: "Sign in as the person who ran kitshn login --passkey.",
    },
    "stale-form": {
      status: 403,
      title: "This page is out of date",
      text: "Open the link from your terminal again, then approve.",
    },
  };

/** The open handoff of `key` for `email`, or why the page refuses it. */
function lookup(sql: SqlStorage, key: string, email: string, now: number): Handoff | Refusal {
  sweepPasskeyCli(sql, now);
  const handoff = readHandoff(sql, key);
  if (handoff === null) return "unknown";
  if (handoff.email !== email) return "other-person";
  if (handoff.token !== null) return "approved";
  return handoff;
}

async function confirm(request: Request, url: URL, { storage, caller, now }: PasskeyCliContext) {
  if (request.method !== "GET" && request.method !== "POST")
    return page(405, "Open the link from your terminal", paragraph("This page takes GET and POST only."));
  if (caller.verifier !== "person")
    return page(403, "Only a person logs in with a passkey", paragraph("Sign in as a person, not a token."));
  if (!caller.passkey)
    return page(
      403,
      "Passkey login required",
      paragraph("This page needs a session of the passkey Access app."),
    );
  if (request.method === "GET") {
    const code = url.searchParams.get("code") ?? "";
    const key = await keyOf(code);
    const csrf = randomText(24);
    const csrfHash = await sha256Hex(csrf);
    const found = storage.transactionSync(() => {
      const handoff = lookup(storage.sql, key, caller.externalId, now);
      // Each view mints a new form token, so only the newest page approves.
      if (typeof handoff !== "string") writeHandoff(storage.sql, key, { ...handoff, csrfHash });
      return handoff;
    });
    if (typeof found === "string") return refusalPage(found, url);
    return page(
      200,
      "Approve the CLI login",
      confirmBody(caller.externalId, found.userCode, found.createdAt, code, csrf),
    );
  }
  // A body that is no form, or a large one, reads as empty, which no handoff matches.
  const small = await limitedRequest(request, MAX_SMALL_BODY_BYTES);
  const form = (await small?.formData().catch(() => null)) ?? new FormData();
  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : "";
  };
  // The Worker verified this token (`verifyAccess`), and only the passkey app's token reaches this path.
  const token = request.headers.get(ACCESS_JWT_HEADER) ?? "";
  if (token === "")
    return page(
      400,
      "No passkey token",
      paragraph("No Cloudflare Access passkey token was present on this request."),
    );
  const key = await keyOf(field("code"));
  const csrfHash = await sha256Hex(field("csrf"));
  const outcome = storage.transactionSync((): Refusal | null => {
    const handoff = lookup(storage.sql, key, caller.externalId, now);
    if (typeof handoff === "string") return handoff;
    if (!sameHash(csrfHash, handoff.csrfHash)) return "stale-form";
    writeHandoff(storage.sql, key, {
      ...handoff,
      token,
      csrfHash: null,
      expiresAt: Math.min(handoff.expiresAt, now + APPROVED_MS),
    });
    return null;
  });
  if (outcome !== null) return refusalPage(outcome, url);
  return page(200, "Passkey confirmed", paragraph("You can close this tab and return to your terminal."));
}

const formatUtcTime = (ms: number) => `${new Date(ms).toISOString().slice(11, 19)} UTC`;

const confirmBody = (email: string, userCode: string, createdAt: number, code: string, csrf: string) => `
<p>Signed in as <strong>${escapeHtml(email)}</strong>.</p>
<p>Approve only if you ran <strong>kitshn login --passkey</strong> or <strong>kitshn export</strong> yourself just now (started at ${escapeHtml(formatUtcTime(createdAt))}) and this code matches your terminal.</p>
<p>For ten minutes, that computer can then do everything that needs your passkey. It can change who has access, export this kitshn and read the recovery key.</p>
<p class="code">${escapeHtml(userCode)}</p>
<form method="POST" action="${escapeHtml(`${PASSKEY_CLI_PATH}?code=${encodeURIComponent(code)}`)}">
<input type="hidden" name="code" value="${escapeHtml(code)}">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<button type="submit">Approve CLI login</button>
</form>`;

const refusalPage = (refusal: Refusal, { origin }: URL) => {
  const { status, title, text } = REFUSALS[refusal];
  const extra =
    refusal === "other-person"
      ? // Without its code: that belongs to the person who ran the command.
        `<p><a href="${escapeHtml(`${ACCESS_LOGOUT_PATH}?returnTo=${encodeURIComponent(origin + "/")}`)}">Sign out of Cloudflare Access</a> to switch accounts, then open the link from the terminal again. This also signs you out of other apps behind Cloudflare Access.</p>`
      : "";
  return page(status, title, `${paragraph(text)}${extra}`);
};

// ── responses ────────────────────────────────────────────────────────────────

const failure = (code: OpError["code"], message: string) => ({ ok: false, error: { code, message } });
const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  // Keep the origin on the approval POST without sending the handoff URL as a referrer.
  "referrer-policy": "strict-origin",
  "content-security-policy":
    "default-src 'none'; base-uri 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
};

const STYLE = `
:root { --paper: #fffdf5; --ink: #1d1b16; --accent: #ffd84d; --muted: #5f5a4e; color-scheme: light dark; }
@media (prefers-color-scheme: dark) { :root { --paper: #17150f; --ink: #f3efe2; --muted: #b5ae9c; } }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--paper); color: var(--ink);
  font: 16px/1.5 system-ui, sans-serif; }
main { box-sizing: border-box; width: min(28rem, calc(100vw - 32px)); padding: 24px; border: 1.5px solid var(--ink);
  border-radius: 12px; box-shadow: 4px 4px 0 var(--ink); }
h1 { margin: 0 0 12px; font-size: 1.35rem; line-height: 1.2; }
p { margin: 0 0 12px; color: var(--muted); }
strong { color: var(--ink); overflow-wrap: anywhere; }
.code { margin: 16px 0; color: var(--ink); font: 700 2rem/1.2 ui-monospace, monospace; letter-spacing: 0.08em;
  text-align: center; }
button { width: 100%; padding: 12px; border: 1.5px solid var(--ink); border-radius: 8px; background: var(--accent);
  color: #1d1b16; box-shadow: 3px 3px 0 var(--ink); font: 700 1rem system-ui, sans-serif; cursor: pointer; }
button:active { transform: translate(2px, 2px); box-shadow: 1px 1px 0 var(--ink); }`;

const paragraph = (text: string) => `<p>${escapeHtml(text)}</p>`;

/** A page of kitshn's own: `title` is plain text, `body` is HTML that the caller escaped. */
const page = (status: number, title: string, body: string) =>
  new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · kitshn</title><style>${STYLE}</style></head>
<body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`,
    { status, headers: HTML_HEADERS },
  );
