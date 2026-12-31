import { cookieParts } from "../shared/content-login.ts";
import { MAX_INPUT_DEPTH, nestsDeeper } from "@kitshn/core/active-site";
import { dailyLimit } from "../plan-limit.ts";
import { offer } from "./offer.ts";
import { IDENTITY_PREFIX, PROOF_PREFIX } from "../kernel/router.ts";
import { ACCESS_JWT_HEADER } from "../plugins/cf-access.ts";
import { readLimited } from "../shared/read-limited.ts";
import { fingerprint, type NativeKey } from "./enrollment.ts";
import { browserRegistration, desktop, nativeResponse, registrationChallenge } from "./http-registration.ts";
import { hasProof } from "./proof.ts";
import {
  allow,
  CallRefused,
  decoded,
  digest,
  Refused,
  wellFormed,
  type Session,
  type Sessions,
} from "./session.ts";
import { afterwards, otherSessions, signOut, signOutQuestion } from "./sign-out.ts";
import { CLIENT_HEADER, refusalText, type MemberId, type Refusal, wentAhead } from "@kitshn/core";
import { identitySnapshot } from "../db/identity-store.ts";
import { addChange } from "../db/store.ts";
import { encodePatch } from "../kernel/changes.ts";
import { operationReference } from "../kernel/operation-references.ts";
import { ASKS_NOBODY, howItEnded, movesTo, requestCommand, type Whom } from "../kernel/operation-requests.ts";
import { olderProgram } from "../kernel/outdated-calls.ts";
import { hasStart } from "../kernel/starts.ts";
import { endAccess, NOTHING_ENDED, type EndedAccess } from "../kernel/passes.ts";
import { explainTo, policyMap } from "../sharing/map.ts";
import { proveShares, provedTarget, waitsForPasskey } from "../sharing/proved.ts";
import {
  decodeResponse,
  decodeViews,
  inboxShows,
  openInbox,
  type Need,
  type RequestActions,
  type Transport,
} from "./transport.ts";

const cookie = "__Host-kitshn-login";
const accepted = { accepted: true };
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });
const string = (value: unknown) => {
  wellFormed(typeof value === "string" && value.length > 0);
  return value;
};
type Body = Record<string, unknown>;
async function payload(request: Request): Promise<Body> {
  wellFormed(
    request.method === "POST" &&
      request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json",
  );
  const bytes = await readLimited(request.body, 65536);
  wellFormed(bytes);
  const body: unknown = decoded(() => JSON.parse(new TextDecoder().decode(bytes)));
  wellFormed(body && typeof body === "object" && !Array.isArray(body) && !nestsDeeper(body, MAX_INPUT_DEPTH));
  return body as Body;
}
function loginCookies(h: Headers) {
  return cookieParts(h.get("cookie")).filter((x) => x.startsWith(cookie + "="));
}
export function hasLoginCookie(h: Headers) {
  return loginCookies(h).length !== 0;
}
/** The login that a request names, whoever sends it: a browser in its cookie, any other client in a header. */
export const namedLogin = (h: Headers) =>
  h.get("Kitshn-Login") ?? loginCookies(h)[0]?.slice(cookie.length + 1);
/** The login that a read of the map comes from, only to say which requests came from another one. It grants nothing. */
export function readingSession(request: Request, s: Sessions, member: string): string | null {
  const handle = namedLogin(request.headers);
  if (!handle) return null;
  try {
    const session = byHandle(s, handle);
    return session.member === member ? session.id : null;
  } catch (error) {
    if (error instanceof Refused) return null;
    throw error;
  }
}
function credentials(request: Request, s: Sessions) {
  const h = request.headers;
  const origin = h.get("origin");
  const native = origin === null;
  const cookies = loginCookies(h);
  wellFormed(new URL(request.url).origin === s.auth.origin && !h.has("authorization"));
  if (native) wellFormed(!h.has("cookie") && !h.has("sec-fetch-site"));
  else
    wellFormed(
      origin === s.auth.origin &&
        (!h.has("sec-fetch-site") || h.get("sec-fetch-site") === "same-origin") &&
        !h.has("Kitshn-Login") &&
        cookies.length <= 1,
    );
  const handle = native ? (h.get("Kitshn-Login") ?? undefined) : cookies[0]?.slice(cookie.length + 1);
  wellFormed(handle === undefined || /^[\w-]{43}$/.test(handle));
  return { native, handle, token: string(h.get(ACCESS_JWT_HEADER)) };
}
const BROWSERS = [
  ["Edg", "Edge"],
  ["Firefox", "Firefox"],
  ["Chrome", "Chrome"],
  ["Safari", "Safari"],
] as const;
const SYSTEMS = [
  ["iPhone", "an iPhone"],
  ["iPad", "an iPad"],
  ["Android", "Android"],
  ["Mac", "a Mac"],
  ["Windows", "Windows"],
  ["Linux", "Linux"],
] as const;
/** How a login names itself: a client in `device`, a browser in its usual header. The person reads it as a hint. */
function loginName(request: Request, native: boolean, device: unknown) {
  if (native) {
    if (device === undefined) return "An app or terminal";
    wellFormed(typeof device === "string" && /^[^\p{Cc}\p{Bidi_Control}]{1,80}$/u.test(device));
    return device;
  }
  const agent = request.headers.get("user-agent") ?? "";
  const find = (names: readonly (readonly [string, string])[]) =>
    names.find(([key]) => agent.includes(key))?.[1];
  const system = find(SYSTEMS);
  return (find(BROWSERS) ?? "A browser") + (system ? " on " + system : "");
}
function person(s: Sessions, actor: Session) {
  return {
    kind: "person",
    origin: s.auth.origin,
    installation: s.auth.installation,
    member: actor.member,
    email: s.live(actor.id).email,
  };
}
function setCookie(reply: Response, value: string) {
  reply.headers.set(
    "set-cookie",
    `${cookie}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict${value ? "" : "; Max-Age=0"}`,
  );
  return reply;
}
function byHandle(s: Sessions, handle: string) {
  const row = s.sql
    .exec<{ id: string }>("SELECT id FROM auth_sessions WHERE handle_hash=? AND active=1", digest(handle))
    .toArray()[0];
  allow(row, { reason: "signed-out" });
  return s.current(row.id);
}
/** The login of the browser that sends an ordinary call from the map itself, or null. It must be of this same person. */
export function pageSession(request: Request, s: Sessions, member: string) {
  if (request.headers.get("origin") !== s.auth.origin) return null;
  try {
    const { handle } = credentials(request, s);
    const session = handle === undefined ? null : byHandle(s, handle);
    return session?.member === member ? session : null;
  } catch (error) {
    if (error instanceof Refused) return null;
    throw error;
  }
}
export async function operationSession(request: Request, runtime: Transport, member: string) {
  const { token, handle } = credentials(request, runtime.sessions);
  allow(handle, { reason: "signed-out" });
  const { session } = await runtime.sessions.authenticate(token, handle);
  allow(session.member === member, { reason: "another-account" });
  return session;
}

/** More of them than one page keeps open. */
const OPENED_MAX = 50;
/** The requests that the page shows, also when they are over. An older page and the CLI name one. */
function openedIn({ opened }: Body): readonly string[] {
  if (opened === undefined) return [];
  if (!Array.isArray(opened)) return [string(opened)];
  wellFormed(opened.length <= OPENED_MAX);
  return opened.map(string);
}
function inbox(ctx: DurableObjectState, runtime: Transport, actor: Session, body: Body) {
  const { sessions: s, requests } = runtime;
  wellFormed(requests);
  const viewer = person(s, actor);
  const needs: ({ readonly requestId: string } & Need)[] = [];
  const views = decodeViews(
    requests.list(actor, openedIn(body), (requestId, need) => needs.push({ requestId, ...need })),
  );
  wellFormed(views.every((v) => v.installation === viewer.installation));
  inboxShows(
    ctx,
    actor.id,
    views.map(({ id }) => id),
  );
  const login = s.live(actor.id);
  const devices = s.sql
    .exec<{ id: string; method: string }>(
      "SELECT id,method FROM verification_keys WHERE member=? AND authority=? AND revoked=0 ORDER BY id",
      actor.member,
      login.authority,
    )
    .toArray()
    .map(({ id, method }) => ({ id, label: method, expiresAt: null }));
  const sessions = otherSessions(s, actor).map(({ reference, name, expires }) => ({
    id: reference,
    label: name,
    expiresAt: expires,
  }));
  return json({
    person: viewer,
    origin: viewer.origin,
    installation: viewer.installation,
    member: viewer.member,
    requests: views,
    // Apart from the requests: a command line approves none that has a part which it does not know.
    moves: Object.fromEntries(
      views.flatMap((view) => {
        const to = view.state === "pending" ? movesTo(s.sql, view) : null;
        return to === null ? [] : [[view.id, to]];
      }),
    ),
    needs,
    sessions,
    devices,
    bound: actor.device,
  });
}
/** What the person reads after "This wasn't me". */
function disowned(
  sql: SqlStorage,
  id: string,
  { name, ended, here, before, undo, others, past }: ReturnType<RequestActions["disown"]>,
  access: EndedAccess,
) {
  const login = ended ? `${name} is signed out` : `${name} was signed out already`;
  const undone =
    undo === "history"
      ? "What kitshn can undo is in History."
      : undo === "nothing"
        ? "It only read something, and nobody can take that back."
        : typeof undo === "object" && undo !== null
          ? "It cannot be undone."
          : undo === "call"
            ? "Undo it by hand."
            : "";
  const job = (past ?? operationReference(sql, id))?.job ?? "";
  const ran = past ? howItEnded(sql, past) : requestCommand(sql, id).ran;
  const { jobs, closes, looks, codes } = access;
  /** The hour of a terminal or a port did nothing else than to open it. */
  const opens = looks.includes(id) || closes.includes(job);
  const did =
    before !== "consumed" || opens || codes.includes(id)
      ? ""
      : jobs.some((each) => each.id === job)
        ? "What it asked for did not start, and cannot start any more."
        : ran === "unsure"
          ? "It is not known whether what it asked for started. Look at the Jobs of its card."
          : hasStart(sql, id)
            ? "The deploy that it started still goes on."
            : ran === "runs" || ran === "starts"
              ? "The command still goes on. You can stop it in the Jobs of its card."
              : wentAhead(ran)
                ? `What the request did stays. ${undone}`.trim()
                : "";
  return [
    before !== null
      ? `${login}.`
      : ended
        ? `${login}, and the request is closed.`
        : `The request is closed. ${login}.`,
    ...(did ? [did] : []),
    ...afterwards(sql, access, others, "other ", here),
  ].join(" ");
}
/** What a look at the passkey login that is too old, or not there, can cause. */
const WAITS: readonly Refusal["reason"][] = ["provider-unreachable", "passkey-unconfirmed", "approval-waits"];
/**
 * Does it at once, and only after a new look at the passkey login where that decides: a passkey counts for it, and the
 * last look is older than a minute. A refusal wrote nothing. Without a look the second one stands.
 */
async function withLook<T>({ requests, sessions: s }: Transport, actor: Session, act: () => T): Promise<T> {
  try {
    return act();
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    const { reason } = error.refusal;
    // A proof that nobody can check now is as good as none.
    if (!WAITS.includes(reason) && !(reason === "verify-first" && hasProof(s, actor.id))) throw error;
    await requests?.prepare?.();
    s.current(actor.id);
    return act();
  }
}
async function answer(
  runtime: Transport,
  actor: Session,
  body: Body,
  path: string,
  passkey: boolean,
  token: string,
  /** A program from before the command line printed whole commands. `unnamed`: it does not say what it is. */
  old: { readonly unnamed: boolean } | null,
) {
  const { requests, sessions: s } = runtime;
  wellFormed(requests);
  const response = decoded(() => decodeResponse(body.response));
  // The page names who pressed, because another tab can have signed in as somebody else since.
  allow(body.viewer === undefined || body.viewer === actor.member, { reason: "another-account" });
  const actions = requests.actions(actor);
  if (old && response.action === "approve" && requestCommand(s.sql, response.requestId).command) {
    // Whoever may not approve it hears the same as for any other request.
    actions.answerRequirements(response);
    throw new Refused({
      reason: "old-program",
      ...old,
      link: `${s.auth.origin}/ask/${encodeURIComponent(response.requestId)}?request=1`,
    });
  }
  const challenge = path === "challenge";
  if (path === "requirements") {
    wellFormed(!passkey && (response.action === "approve" || response.action === "deny"));
    let requirements = await withLook(runtime, actor, () =>
      requests.actions(s.current(actor.id)).answerRequirements(response),
    );
    if (requirements?.length && hasProof(s, actor.id)) {
      await requests.prepare?.();
      requirements = requests.actions(s.current(actor.id)).answerRequirements(response);
    }
    wellFormed(requirements);
    return json({ requirements });
  }
  if (response.action === "attest") {
    wellFormed(!passkey);
    const provider = string(body.providerId);
    if (challenge) {
      const check = actions.signedChallenge(response, provider);
      wellFormed(check);
      return json(check);
    }
    await requests.prepare?.();
    allow(await actions.attest(response, provider, string(body.attestation)), { reason: "check-failed" });
    return json(accepted);
  }
  const requirement = body.requirement === undefined ? undefined : string(body.requirement);
  /** The answer of this version of the request, by this login. A second one finds that it is answered. */
  const record = () =>
    withLook(runtime, actor, () =>
      allow(requests.actions(s.current(actor.id)).answer(response) === true, { reason: "request-changed" }),
    );
  if (response.action !== "verify" && !requirement) {
    wellFormed(!challenge && !passkey && path === "respond");
    await record();
    return json(accepted);
  }
  wellFormed(response.action !== "verify" || !requirement);
  const purpose = string(body.purpose);
  const keyId = purpose === "access" ? null : purpose.slice(4);
  wellFormed(keyId === null || /^key:[\w-]{43}$/.test(purpose));
  const method = keyId === null ? "access" : s.key(s.live(actor.id), keyId).method;
  wellFormed(method === "access" || method === "browser" || method === "native");
  wellFormed(passkey === (!challenge && method === "access"));
  if (method === "native") {
    allow(actor.device === keyId, { reason: "device-not-linked" });
    if (challenge) allow(fingerprint(body.key as NativeKey) === keyId, { reason: "wrong-key" });
  }
  if (challenge) {
    const { nonce, expires } = await withLook(runtime, actor, () =>
      requests
        .actions(s.current(actor.id))
        .issueProof(response, keyId === null ? "access" : { keyId }, requirement),
    );
    return json({ purpose, nonce, expires });
  }
  // The page sends its proof and the answer in one call. What Cloudflare says about a passkey names no challenge: that
  // only tied the calls of one login together, and here there is one.
  const together = path === "answer";
  // A passkey for another request of this person can count here too, since their page read the Inbox.
  if (together && response.action !== "verify" && actions.answerRequirements(response)?.length === 0) {
    await record();
    return json(accepted);
  }
  const nonce =
    together && keyId === null
      ? actions.issueProof(response, "access", requirement).nonce
      : string(body.nonce);
  await actions.submitProof(
    response,
    nonce,
    keyId === null
      ? { method: "access", token }
      : method === "native"
        ? { method: "native", keyId, signature: string(body.signature) }
        : { method: "browser", keyId, response: body.credential },
    requirement,
  );
  // The proof of whoever asked is their answer.
  if (together && response.action !== "verify") await record();
  return json(accepted);
}

/** The refusal in words, with only the names that this reader can see. */
const explain = (s: Sessions, reader: Session | undefined, refusal: Refusal) =>
  reader === undefined
    ? refusalText(refusal, () => null)
    : explainTo(s.sql, reader.member as MemberId, refusal, s.now());

export async function identityHttp(
  ctx: DurableObjectState,
  runtime: Transport,
  request: Request,
  passkey: boolean,
  /** `ended`: what ended with a login that somebody signed out. */
  changed: (ended?: EndedAccess) => void,
) {
  const { sessions: s, requests } = runtime;
  const url = new URL(request.url);
  const path = url.pathname.slice((passkey ? PROOF_PREFIX : IDENTITY_PREFIX).length);
  let status = 403;
  let reader: Session | undefined;
  try {
    const token = string(request.headers.get(ACCESS_JWT_HEADER));
    wellFormed(url.origin === s.auth.origin);
    if (passkey && path === "desktop" && request.method === "GET")
      return await desktop(runtime, token, string(url.searchParams.get("review")), false);
    wellFormed(!url.search);
    if (passkey && path === "ready" && request.method === "GET")
      return new Response("Return to Kitshn to continue verification.", {
        headers: { "cache-control": "no-store" },
      });
    const client = credentials(request, s);
    const events =
      !passkey &&
      path === "events" &&
      request.method === "GET" &&
      request.headers.get("upgrade")?.toLowerCase() === "websocket";
    const body = events ? {} : await payload(request);
    if (passkey && path === "desktop") {
      wellFormed(!client.native);
      const reply = await desktop(runtime, token, string(body.review), true);
      changed();
      return reply;
    }
    if (!passkey && path === "capabilities") {
      wellFormed(body.version === 1);
      /** Somebody pressed "Sign in" for the account that this browser has now. */
      let replaces = false;
      if (client.handle !== undefined) {
        // A browser cannot discard an expired HttpOnly cookie. Never silently replace a live login.
        wellFormed(!client.native);
        let active = true;
        try {
          byHandle(s, client.handle);
        } catch (error) {
          if (!(error instanceof Refused)) throw error;
          active = false;
        }
        replaces = active && body.replace === true;
        allow(!active || replaces, { reason: "another-account" });
      }
      const name = loginName(request, client.native, body.device);
      const { session, handle } = await s.authenticate(token, undefined, undefined, name);
      wellFormed(handle);
      // Only now, because the new account has its login. As after a sign-out, kitshn makes no share any more that waited for the login before.
      if (replaces) {
        s.leave(client.handle!);
        changed(NOTHING_ENDED);
      }
      const info = { person: person(s, session), expiresAt: session.expires };
      return client.native ? json({ ...info, handle }) : setCookie(json(info), handle);
    }
    if (path === "logout") {
      // Revoking the signed assertion must work even after the handle expired.
      await s.signOut(token, passkey ? "passkey" : "admin", client.handle);
      // It ends nothing of the other logins. The open maps of this person connect again, and this one cannot.
      changed(NOTHING_ENDED);
      return client.native || passkey ? json(accepted) : setCookie(json(accepted), "");
    }
    allow(client.handle, { reason: "signed-out" });
    wellFormed(!passkey || !client.native);
    let actor: Session;
    let access: Awaited<ReturnType<Sessions["passkey"]>> | undefined;
    if (passkey) {
      actor = byHandle(s, client.handle);
      access = await s.passkey(token, actor.id);
    } else {
      actor = (
        await s.authenticate(token, client.handle, () => {
          changed();
        })
      ).session;
    }
    actor = s.current(actor.id);
    status = 409;
    reader = actor;
    if (events) {
      const { 0: clientSocket, 1: server } = new WebSocketPair();
      openInbox(ctx, server, actor.id);
      return new Response(null, { status: 101, webSocket: clientSocket });
    }
    if (!passkey && path === "refresh") return json({ person: person(s, actor), expiresAt: actor.expires });
    // Nearly every answer comes after a quiet minute, and then the look takes most of a second. Only what rests on a
    // passkey waits for it (`withLook`, `Sessions.passkey`).
    const ahead =
      path === "inbox" ||
      path === "requirements" ||
      // The passkey address looked already. A key of this browser comes here, and an earlier yes can rest on a passkey.
      (path === "answer" && passkey) ||
      (path === "challenge" && body.response !== null) ||
      (path === "respond" && body.purpose === undefined);
    await requests?.prepare?.(ahead);
    actor = s.current(actor.id);
    if (!passkey && path === "offer") {
      allow(requests, { reason: "switched-off" });
      return json(await offer(s, actor, requests, body));
    }
    if (!passkey && path.startsWith("sharing/")) {
      allow(typeof requests?.sharing === "function", { reason: "switched-off" });
      // Until 3.1 the page and the command line saved a share here. Now each share is an ordinary call.
      allow(path === "sharing/snapshot" || path === "sharing/review", { reason: "older-program" });
      return json(
        await requests.sharing(actor, path, body, async (name, input) => {
          let whom = ASKS_NOBODY;
          const ask = { intent: null, labels: null, noAsk: true };
          const memberId = actor.member as MemberId;
          const caller = { memberId, preview: false, passkey: false, plugin: null, ask };
          const looks = (now: Whom) => void (whom = now);
          const { result } = await runtime.bindings.dispatch!(
            s,
            actor,
            caller,
            name,
            input,
            null,
            undefined,
            undefined,
            looks,
          );
          if (!result.ok && "error" in result) throw new CallRefused(result.error);
          return whom;
        }),
      );
    }
    // "Show all shares here". It changes nothing for anybody else, so no open page hears of it.
    if (access && path === "shares") {
      const target = provedTarget(body);
      wellFormed(target && Object.keys(body).length === 1);
      const { trust } = identitySnapshot(s.sql);
      const map = policyMap(identitySnapshot(s.sql), actor.member as MemberId, s.now());
      const shares = waitsForPasskey(map, actor.member as MemberId, target, s.now(), trust.defaultAgeMs);
      allow(shares.length > 0, { reason: "needs-control" });
      proveShares(s, actor.id, access, target);
      return json(accepted);
    }
    if (!passkey && path === "inbox") return inbox(ctx, runtime, actor, body);
    if (!passkey && path === "revoking") return json(signOutQuestion(runtime, actor, body));
    if (!passkey && path === "challenge" && body.response === null) {
      const purpose = string(body.purpose);
      wellFormed(client.native === (purpose !== "register-browser"));
      return json(
        s.store.transactionSync(() => ({ purpose, ...registrationChallenge(s, actor, purpose, body.key) })),
      );
    }
    if (!passkey && path === "disown") {
      allow(requests, { reason: "switched-off" });
      const actions = requests.actions(actor);
      const id = string(body.requestId);
      let access: EndedAccess = NOTHING_ENDED;
      const message = s.store.transactionSync(() => {
        const done = actions.disown(id);
        access = endAccess(s.store, done.ends, s.now());
        const more =
          done.others +
            access.jobs.length +
            access.closes.length +
            access.looks.length +
            access.codes.length +
            access.outside.length +
            access.apps.length >
          0;
        // Every owner reads History, and only this person may read the name of their login.
        if (done.before === null || done.ended || more)
          addChange(s.sql, {
            at: s.now(),
            member: actor.member as MemberId,
            summary: `request.disown ${id}`,
            patch: encodePatch([]),
            undoes: null,
            undoBlocked:
              done.before === null
                ? "The request is closed. Send it again instead."
                : "The login is signed out. Sign in there again instead.",
          });
        return disowned(s.sql, id, done, access);
      });
      changed(access);
      return json({ message });
    }
    let reply: Response;
    if (
      path === "respond" ||
      path === "answer" ||
      (!passkey && (path === "challenge" || path === "requirements"))
    )
      reply = await answer(
        runtime,
        actor,
        body,
        path,
        passkey,
        token,
        client.native && olderProgram(request.headers.get(CLIENT_HEADER)) === "cli"
          ? { unnamed: !request.headers.has(CLIENT_HEADER) }
          : null,
      );
    else if (passkey && path === "enroll")
      reply = json({
        keyId: await browserRegistration(runtime, actor, token, string(body.nonce), body.credential),
      });
    else if (!passkey && (path === "enroll" || path === "bind")) {
      wellFormed(client.native && body.response === null);
      reply = json(
        await nativeResponse(
          s,
          actor,
          path === "bind",
          string(body.purpose),
          string(body.nonce),
          string(body.signature),
        ),
      );
    } else if (!passkey && path === "revoke") reply = json(signOut(runtime, actor, body, changed));
    else return json({ error: "unsupported" }, 404);
    if (path !== "challenge" && path !== "requirements") changed();
    return reply;
  } catch (error) {
    if (dailyLimit(error)) throw error;
    if (error instanceof CallRefused) return json({ error: error.error }, status);
    if (error instanceof Refused)
      return json({ error: { code: "refused", ...explain(s, reader, error.refusal) } }, status);
    // Nobody knows how far it came, so this is no refusal and clients keep the change for a later check.
    console.error("v3 identity request failed", path, error);
    return json({ error: "unavailable" }, 500);
  }
}
