import { dailyLimit } from "../plan-limit.ts";
import { temporary } from "./temporary.ts";
import { IDENTITY_PREFIX, PROOF_PREFIX } from "../kernel/router.ts";
import { ACCESS_JWT_HEADER } from "../plugins/cf-access.ts";
import { readLimited } from "../shared/read-limited.ts";
import { fingerprint, type NativeKey } from "./enrollment.ts";
import { browserRegistration, desktop, nativeResponse, registrationChallenge } from "./http-registration.ts";
import {
  digest,
  IdentityUnavailable,
  Refused,
  requireValid,
  type Session,
  type Sessions,
} from "./session.ts";
import { distinctName, refusalText, type MemberId, type Refusal } from "@kitshn/core";
import { identitySnapshot } from "../db/identity-store.ts";
import { policyMap } from "../sharing/map.ts";
import { decodeResponse, decodeViews, identityTag, type Transport } from "./transport.ts";

const cookie = "__Host-kitshn-login";
const accepted = { accepted: true };
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });
const string = (value: unknown) => {
  requireValid(typeof value === "string" && value.length > 0);
  return value;
};
type Body = Record<string, unknown>;
async function payload(request: Request): Promise<Body> {
  requireValid(
    request.method === "POST" &&
      request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json",
  );
  const bytes = await readLimited(request.body, 65536);
  requireValid(bytes);
  const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
  requireValid(body && typeof body === "object" && !Array.isArray(body));
  return body as Body;
}
function loginCookies(h: Headers) {
  return (h.get("cookie") ?? "")
    .split(";")
    .map((x) => x.trim())
    .filter((x) => x.startsWith(cookie + "="));
}
export function hasLoginCookie(h: Headers) {
  return loginCookies(h).length !== 0;
}
function credentials(request: Request, s: Sessions) {
  const h = request.headers;
  const origin = h.get("origin");
  const native = origin === null;
  const cookies = loginCookies(h);
  requireValid(new URL(request.url).origin === s.auth.origin && !h.has("authorization"));
  if (native) requireValid(!h.has("cookie") && !h.has("sec-fetch-site"));
  else
    requireValid(
      origin === s.auth.origin &&
        (!h.has("sec-fetch-site") || h.get("sec-fetch-site") === "same-origin") &&
        !h.has("Kitshn-Login") &&
        cookies.length <= 1,
    );
  const handle = native ? (h.get("Kitshn-Login") ?? undefined) : cookies[0]?.slice(cookie.length + 1);
  requireValid(handle === undefined || /^[\w-]{43}$/.test(handle));
  return { native, handle, token: string(h.get(ACCESS_JWT_HEADER)) };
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
  requireValid(row);
  return s.current(row.id);
}
export async function operationSession(request: Request, runtime: Transport, member: string) {
  const { token, handle } = credentials(request, runtime.sessions);
  requireValid(handle);
  const { session } = await runtime.sessions.authenticate(token, handle, (old, next) =>
    runtime.requests?.rotate?.(old, next),
  );
  requireValid(session.member === member);
  return session;
}

function inbox(runtime: Transport, actor: Session, body: Body) {
  const { sessions: s, requests } = runtime;
  requireValid(requests);
  const viewer = person(s, actor);
  const views = decodeViews(
    requests.list(actor, body.opened === undefined ? undefined : string(body.opened)),
  );
  requireValid(views.every((v) => v.installation === viewer.installation));
  const login = s.live(actor.id);
  const devices = s.sql
    .exec<{ id: string; method: string }>(
      "SELECT id,method FROM verification_keys WHERE member=? AND authority=? AND revoked=0 ORDER BY id",
      actor.member,
      login.authority,
    )
    .toArray()
    .map(({ id, method }) => ({ id, label: method, expiresAt: null }));
  const sessions = otherSessions(s, actor).map(({ reference, expires }) => ({
    id: reference,
    label: "Access",
    expiresAt: expires,
  }));
  return json({
    person: viewer,
    origin: viewer.origin,
    installation: viewer.installation,
    member: viewer.member,
    requests: views,
    sessions,
    devices,
    bound: actor.device,
  });
}
function otherSessions(s: Sessions, actor: Session) {
  const login = s.live(actor.id);
  return s.sql
    .exec<{ id: string; expires: number }>(
      `SELECT id,expires FROM auth_sessions WHERE member=? AND authority=? AND active=1 AND id<>? AND expires>? AND digest NOT IN (SELECT digest FROM auth_signouts) AND (device IS NULL OR device IN (SELECT id FROM verification_keys WHERE revoked=0)) ORDER BY expires,id`,
      actor.member,
      login.authority,
      actor.id,
      s.now(),
    )
    .toArray()
    .map((row) => ({ ...row, reference: digest("revoke:" + row.id) }));
}
function revoke(runtime: Transport, actor: Session, body: Body) {
  const { sessions: s, bindings } = runtime;
  const target = string(body.target);
  s.store.transactionSync(() => {
    if (body.kind === "devices") {
      requireValid(bindings.authorizeKey?.(actor, "revoke", target) === true);
      s.revokeKey(actor.id, target);
    } else {
      requireValid(body.kind === "sessions");
      const found = otherSessions(s, actor).find((x) => x.reference === target);
      requireValid(found);
      s.sql.exec("UPDATE auth_sessions SET active=0 WHERE id=?", found.id);
    }
  });
  return json(accepted);
}
async function answer(
  runtime: Transport,
  actor: Session,
  body: Body,
  path: string,
  passkey: boolean,
  token: string,
) {
  const { requests, sessions: s } = runtime;
  requireValid(requests);
  const response = decodeResponse(body.response);
  const actions = requests.actions(actor);
  const challenge = path === "challenge";
  if (path === "requirements") {
    requireValid(!passkey && (response.action === "approve" || response.action === "deny"));
    const requirements = actions.answerRequirements(response);
    requireValid(requirements);
    return json({ requirements });
  }
  if (response.action === "attest") {
    requireValid(!passkey);
    const provider = string(body.providerId);
    if (challenge) {
      const check = actions.signedChallenge(response, provider);
      requireValid(check);
      return json(check);
    }
    requireValid(await actions.attest(response, provider, string(body.attestation)));
    return json(accepted);
  }
  const requirement = body.requirement === undefined ? undefined : string(body.requirement);
  if (response.action !== "verify" && !requirement) {
    requireValid(!challenge && !passkey && actions.answer(response) === true);
    return json(accepted);
  }
  requireValid(response.action !== "verify" || !requirement);
  const purpose = string(body.purpose);
  const keyId = purpose === "access" ? null : purpose.slice(4);
  requireValid(keyId === null || /^key:[\w-]{43}$/.test(purpose));
  const method = keyId === null ? "access" : s.key(s.live(actor.id), keyId).method;
  requireValid(method === "access" || method === "browser" || method === "native");
  requireValid(passkey === (!challenge && method === "access"));
  if (method === "native") {
    requireValid(actor.device === keyId);
    if (challenge) requireValid(fingerprint(body.key as NativeKey) === keyId);
  }
  if (challenge) {
    const { nonce, expires } = actions.issueProof(
      response,
      keyId === null ? "access" : { keyId },
      requirement,
    );
    return json({ purpose, nonce, expires });
  }
  await actions.submitProof(
    response,
    string(body.nonce),
    keyId === null
      ? { method: "access", token }
      : method === "native"
        ? { method: "native", keyId, signature: string(body.signature) }
        : { method: "browser", keyId, response: body.credential },
    requirement,
  );
  return json(accepted);
}

/** The refusal in words, with only the names that this reader can see. */
function explain(s: Sessions, reader: Session, refusal: Refusal) {
  const { visible } = policyMap(identitySnapshot(s.sql), reader.member as MemberId, s.now());
  const seen = { members: new Map(visible.members.map((member) => [member.id, member])) };
  return refusalText(refusal, (id) => (seen.members.has(id) ? distinctName(seen, id) : null));
}

export async function identityHttp(
  ctx: DurableObjectState,
  runtime: Transport,
  request: Request,
  passkey: boolean,
  changed: () => void,
) {
  const { sessions: s, requests } = runtime;
  const url = new URL(request.url);
  const path = url.pathname.slice((passkey ? PROOF_PREFIX : IDENTITY_PREFIX).length);
  let status = 403;
  let reader: Session | undefined;
  try {
    const token = string(request.headers.get(ACCESS_JWT_HEADER));
    requireValid(url.origin === s.auth.origin);
    if (passkey && path === "desktop" && request.method === "GET")
      return await desktop(runtime, token, string(url.searchParams.get("review")), false);
    requireValid(!url.search);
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
      requireValid(!client.native);
      const reply = await desktop(runtime, token, string(body.review), true);
      changed();
      return reply;
    }
    if (!passkey && path === "capabilities") {
      requireValid(body.version === 1);
      if (client.handle !== undefined) {
        // A browser cannot discard an expired HttpOnly cookie. Never silently replace a live login.
        requireValid(!client.native);
        let active = true;
        try {
          byHandle(s, client.handle);
        } catch (error) {
          if (!(error instanceof IdentityUnavailable)) throw error;
          active = false;
        }
        requireValid(!active);
      }
      const { session, handle } = await s.authenticate(token);
      requireValid(handle);
      const info = { person: person(s, session), expiresAt: session.expires };
      return client.native ? json({ ...info, handle }) : setCookie(json(info), handle);
    }
    if (path === "logout") {
      // Revoking the signed assertion must work even after the handle expired.
      await s.signOut(token, passkey ? "passkey" : "admin", client.handle);
      changed();
      return client.native || passkey ? json(accepted) : setCookie(json(accepted), "");
    }
    requireValid(client.handle && (!passkey || !client.native));
    let actor: Session;
    if (passkey) {
      actor = byHandle(s, client.handle);
      await s.passkey(token, actor.id);
    } else {
      actor = (
        await s.authenticate(token, client.handle, (old, next) => {
          requests?.rotate?.(old, next);
          changed();
        })
      ).session;
    }
    actor = s.current(actor.id);
    status = 409;
    reader = actor;
    if (events) {
      const { 0: clientSocket, 1: server } = new WebSocketPair();
      ctx.acceptWebSocket(server, [identityTag]);
      server.serializeAttachment(actor.id);
      return new Response(null, { status: 101, webSocket: clientSocket });
    }
    if (!passkey && path === "refresh") return json({ person: person(s, actor), expiresAt: actor.expires });
    await requests?.prepare?.();
    actor = s.current(actor.id);
    if (!passkey && path === "temporary") {
      requireValid(requests);
      const result = await temporary(s, actor, requests, body);
      if (body.action === "commit") changed();
      return json(result);
    }
    if (!passkey && path.startsWith("sharing/")) {
      requireValid(typeof requests?.sharing === "function");
      const result = await requests.sharing(actor, path, body);
      if (path === "sharing/commit") changed();
      return json(result);
    }
    if (!passkey && path === "inbox") return inbox(runtime, actor, body);
    if (!passkey && path === "challenge" && body.response === null) {
      const purpose = string(body.purpose);
      requireValid(client.native === (purpose !== "register-browser"));
      return json(
        s.store.transactionSync(() => ({ purpose, ...registrationChallenge(s, actor, purpose, body.key) })),
      );
    }
    let reply: Response;
    if (path === "respond" || (!passkey && (path === "challenge" || path === "requirements")))
      reply = await answer(runtime, actor, body, path, passkey, token);
    else if (passkey && path === "enroll")
      reply = json({
        keyId: await browserRegistration(runtime, actor, token, string(body.nonce), body.credential),
      });
    else if (!passkey && (path === "enroll" || path === "bind")) {
      requireValid(client.native && body.response === null);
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
    } else if (!passkey && path === "revoke") reply = revoke(runtime, actor, body);
    else return json({ error: "unsupported" }, 404);
    if (path !== "challenge" && path !== "requirements") changed();
    return reply;
  } catch (error) {
    if (dailyLimit(error)) throw error;
    if (reader && error instanceof Refused)
      return json({ error: { code: "refused", ...explain(s, reader, error.refusal) } }, status);
    return json({ error: status === 403 ? "reconnect" : "unavailable" }, status);
  }
}
