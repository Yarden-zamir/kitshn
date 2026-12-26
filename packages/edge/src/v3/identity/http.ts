import { dailyLimit } from "../plan-limit.ts";
import { temporary } from "./temporary.ts";
import { IDENTITY_PREFIX, PROOF_PREFIX } from "../kernel/router.ts";
import { ACCESS_JWT_HEADER } from "../plugins/cf-access.ts";
import { readLimited } from "../shared/read-limited.ts";
import { fingerprint, type NativeKey } from "./enrollment.ts";
import { browserRegistration, desktop, nativeResponse, registrationChallenge } from "./http-registration.ts";
import { leftOpen } from "./left-open.ts";
import { allow, decoded, digest, Refused, wellFormed, type Session, type Sessions } from "./session.ts";
import {
  distinctName,
  refusalNames,
  refusalText,
  type MemberId,
  type Refusal,
  utcTime,
  wentAhead,
} from "@kitshn/core";
import { identitySnapshot } from "../db/identity-store.ts";
import { addChange } from "../db/store.ts";
import { encodePatch } from "../kernel/changes.ts";
import { operationReference } from "../kernel/operation-references.ts";
import { requestCommand } from "../kernel/operation-requests.ts";
import { openPorts } from "../kernel/openers.ts";
import { hasStart } from "../kernel/starts.ts";
import { endAccess, NOTHING_ENDED, type EndedAccess } from "../kernel/passes.ts";
import { policyMap } from "../sharing/map.ts";
import {
  decodeResponse,
  decodeViews,
  identityTag,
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
  wellFormed(body && typeof body === "object" && !Array.isArray(body));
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
/** The login that a request names, whoever sends it: a browser in its cookie, any other client in a header. */
export const namedLogin = (h: Headers) =>
  h.get("Kitshn-Login") ?? loginCookies(h)[0]?.slice(cookie.length + 1);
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
export async function operationSession(request: Request, runtime: Transport, member: string) {
  const { token, handle } = credentials(request, runtime.sessions);
  allow(handle, { reason: "signed-out" });
  const { session } = await runtime.sessions.authenticate(token, handle);
  allow(session.member === member, { reason: "another-account" });
  return session;
}

function inbox(runtime: Transport, actor: Session, body: Body) {
  const { sessions: s, requests } = runtime;
  wellFormed(requests);
  const viewer = person(s, actor);
  const views = decodeViews(
    requests.list(actor, body.opened === undefined ? undefined : string(body.opened)),
  );
  wellFormed(views.every((v) => v.installation === viewer.installation));
  const login = s.live(actor.id);
  const own = s.starter(actor.id).login;
  const leaves = leftOpen(s, actor);
  /** What the person reads before they sign these out. `shared`: this login ends too, because it is on their sign-in. */
  const says = (logins: readonly string[]) => {
    const others = logins.filter((login) => login !== own);
    return { shared: others.some((login) => s.endsWith(login).includes(own)), ...leaves(others) };
  };
  const devices = s.sql
    .exec<{ id: string; method: string }>(
      "SELECT id,method FROM verification_keys WHERE member=? AND authority=? AND revoked=0 ORDER BY id",
      actor.member,
      login.authority,
    )
    .toArray()
    .map(({ id, method }) => ({ id, label: method, expiresAt: null, ...says(s.loginsOf(id)) }));
  const sessions = otherSessions(s, actor).map(({ reference, login, name, expires }) => ({
    id: reference,
    label: name,
    expiresAt: expires,
    ...says([login]),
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
    .exec<{ id: string; login: string; name: string; expires: number }>(
      `SELECT id,handle_hash AS login,name,expires FROM auth_sessions WHERE member=? AND authority=? AND active=1 AND id<>? AND expires>? AND digest NOT IN (SELECT digest FROM auth_signouts) AND (device IS NULL OR device IN (SELECT id FROM verification_keys WHERE revoked=0)) ORDER BY expires,id`,
      actor.member,
      login.authority,
      actor.id,
      s.now(),
    )
    .toArray()
    .map((row) => ({ ...row, reference: digest("revoke:" + row.id) }));
}
/** What the person reads after "This wasn't me". */
function disowned(
  sql: SqlStorage,
  id: string,
  { name, ended, here, before, undo, others }: ReturnType<RequestActions["disown"]>,
  { jobs, closes, looks, outside }: EndedAccess,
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
  const { ran } = requestCommand(sql, id);
  const job = operationReference(sql, id)?.job ?? "";
  const closed = closes.length + looks.length + outside.filter((each) => "tail" in each).length > 0;
  /** The hour of a terminal or a port did nothing else than to open it. */
  const opens = looks.includes(id) || closes.includes(job);
  const did =
    before !== "consumed" || opens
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
    ...(closed ? ["kitshn closed what it had open, such as a terminal or a port."] : []),
    ...openPorts(sql, outside).map((port) =>
      port.until === null
        ? `${port.name} stays open at its address until somebody stops it.`
        : `${port.name} stays open for ${port.ip} until ${utcTime(port.until)}, because its machine cannot close that before.`,
    ),
    ...(others === 0
      ? []
      : [
          `${others === 1 ? "Its other open request is" : `Its ${others} other open requests are`} closed too.`,
        ]),
    ...(here ? ["You are signed out here too."] : []),
  ].join(" ");
}
function revoke(runtime: Transport, actor: Session, body: Body, changed: (ended: EndedAccess) => void) {
  const { sessions: s, bindings } = runtime;
  const target = string(body.target);
  const own = s.starter(actor.id).login;
  const ended = s.store.transactionSync(() => {
    let revoked: readonly string[];
    if (body.kind === "devices") {
      allow(bindings.authorizeKey?.(actor, "revoke", target) === true, { reason: "device-removed" });
      revoked = s.loginsOf(target);
      s.revokeKey(actor.id, target);
    } else {
      wellFormed(body.kind === "sessions");
      const found = otherSessions(s, actor).find((x) => x.reference === target);
      allow(found, { reason: "session-gone" });
      revoked = [found.login];
    }
    if (revoked.length === 0) return NOTHING_ENDED;
    // The login that says it ends only with its own device, or with a sign-in that it shares.
    const others = revoked.filter((login) => login !== own);
    const who = s.ending(others, actor.member, own);
    s.end(
      others.flatMap((login) => s.signIns(login)),
      who.logins,
    );
    return endAccess(s.sql, revoked.includes(own) ? { ...who, logins: [...who.logins, own] } : who, s.now());
  });
  changed(ended);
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
  wellFormed(requests);
  const response = decoded(() => decodeResponse(body.response));
  const actions = requests.actions(actor);
  const challenge = path === "challenge";
  if (path === "requirements") {
    wellFormed(!passkey && (response.action === "approve" || response.action === "deny"));
    const requirements = actions.answerRequirements(response);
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
    allow(await actions.attest(response, provider, string(body.attestation)), { reason: "check-failed" });
    return json(accepted);
  }
  const requirement = body.requirement === undefined ? undefined : string(body.requirement);
  if (response.action !== "verify" && !requirement) {
    wellFormed(!challenge && !passkey);
    allow(actions.answer(response) === true, { reason: "request-changed" });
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
function explain(s: Sessions, reader: Session | undefined, refusal: Refusal) {
  // Most reasons name nobody, and then nobody pays for the map.
  if (reader === undefined || refusalNames(refusal).length === 0) return refusalText(refusal, () => null);
  const { visible } = policyMap(identitySnapshot(s.sql), reader.member as MemberId, s.now());
  const seen = { members: new Map(visible.members.map((member) => [member.id, member])) };
  return refusalText(refusal, (id) => (seen.members.has(id) ? distinctName(seen, id) : null));
}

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
        allow(!active, { reason: "another-account" });
      }
      const name = loginName(request, client.native, body.device);
      const { session, handle } = await s.authenticate(token, undefined, undefined, name);
      wellFormed(handle);
      const info = { person: person(s, session), expiresAt: session.expires };
      return client.native ? json({ ...info, handle }) : setCookie(json(info), handle);
    }
    if (path === "logout") {
      // Revoking the signed assertion must work even after the handle expired.
      await s.signOut(token, passkey ? "passkey" : "admin", client.handle);
      changed();
      return client.native || passkey ? json(accepted) : setCookie(json(accepted), "");
    }
    allow(client.handle, { reason: "signed-out" });
    wellFormed(!passkey || !client.native);
    let actor: Session;
    if (passkey) {
      actor = byHandle(s, client.handle);
      await s.passkey(token, actor.id);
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
      ctx.acceptWebSocket(server, [identityTag]);
      server.serializeAttachment(actor.id);
      return new Response(null, { status: 101, webSocket: clientSocket });
    }
    if (!passkey && path === "refresh") return json({ person: person(s, actor), expiresAt: actor.expires });
    await requests?.prepare?.();
    actor = s.current(actor.id);
    if (!passkey && path === "temporary") {
      allow(requests, { reason: "switched-off" });
      const result = await temporary(s, actor, requests, body);
      if (body.action === "commit") changed();
      return json(result);
    }
    if (!passkey && path.startsWith("sharing/")) {
      allow(typeof requests?.sharing === "function", { reason: "switched-off" });
      const result = (await requests.sharing(actor, path, body)) as { refusal?: Refusal };
      if (path === "sharing/commit") changed();
      const { refusal, ...rest } = result;
      return json(refusal ? { ...rest, error: { code: "refused", ...explain(s, actor, refusal) } } : result);
    }
    if (!passkey && path === "inbox") return inbox(runtime, actor, body);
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
        access = endAccess(s.sql, done.ends, s.now());
        const more =
          done.others +
            access.jobs.length +
            access.closes.length +
            access.looks.length +
            access.outside.length >
          0;
        // Every owner reads History, and only this person may read the name of their login.
        if (done.before === null || done.ended || more)
          addChange(s.sql, {
            at: s.now(),
            member: actor.member as MemberId,
            summary: "request.disown",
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
    if (path === "respond" || (!passkey && (path === "challenge" || path === "requirements")))
      reply = await answer(runtime, actor, body, path, passkey, token);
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
    } else if (!passkey && path === "revoke") reply = revoke(runtime, actor, body, changed);
    else return json({ error: "unsupported" }, 404);
    if (path !== "challenge" && path !== "requirements") changed();
    return reply;
  } catch (error) {
    if (dailyLimit(error)) throw error;
    if (error instanceof Refused)
      return json({ error: { code: "refused", ...explain(s, reader, error.refusal) } }, status);
    // Nobody knows how far it came, so this is no refusal and clients keep the change for a later check.
    console.error("v3 identity request failed", path, error);
    return json({ error: "unavailable" }, 500);
  }
}
