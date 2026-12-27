import { escapeHtml } from "@kitshn/core/publish";
import { issue, pending, type Attempt, type Challenge, type Purpose } from "./challenge.ts";
import {
  bindNative,
  enrollBrowser,
  enrollNative,
  fingerprint,
  verifyNative,
  type NativeKey,
} from "./enrollment.ts";
import { randomId, type Session, type Sessions, allow, wellFormed } from "./session.ts";
import type { Transport } from "./transport.ts";
import { browserVerifier } from "./webauthn.ts";

function registration(actor: Session, scope: string): Attempt {
  return { session: actor.id, attempt: "registration", scope, deadline: actor.expires };
}
export function registrationChallenge(s: Sessions, actor: Session, purpose: string, input: unknown) {
  allow(!actor.device, { reason: "device-linked" });
  if (purpose === "register-browser") {
    wellFormed(input === undefined);
    return issue(s, registration(actor, purpose), purpose);
  }
  wellFormed(input !== null && typeof input === "object");
  const { algorithm, spki } = input as NativeKey;
  wellFormed(
    (algorithm === "ES256" || algorithm === "RS256") && typeof spki === "string" && spki.length <= 2048,
  );
  const key = { algorithm, spki };
  const id = fingerprint(key);
  wellFormed(purpose === "bind:" + id || purpose === "register-native:" + id);
  const scope = JSON.stringify(key);
  // At most one native enrollment or reconnect in progress per login.
  s.sql.exec(
    "DELETE FROM verification_challenges WHERE session=? AND attempt='registration' AND purpose<>'register-browser' AND (scope<>? OR purpose<>?)",
    actor.id,
    scope,
    purpose,
  );
  return issue(s, registration(actor, scope), purpose as Purpose);
}

export async function nativeResponse(
  s: Sessions,
  actor: Session,
  bind: boolean,
  purpose: string,
  nonce: string,
  signature: string,
) {
  const row = s.sql
    .exec<Challenge>(
      "SELECT * FROM verification_challenges WHERE nonce=? AND session=? AND attempt='registration'",
      nonce,
      actor.id,
    )
    .toArray()[0];
  allow(row && row.purpose === purpose, { reason: "verification-expired" });
  const key = JSON.parse(row.scope) as NativeKey;
  const id = fingerprint(key);
  wellFormed(purpose === (bind ? "bind:" : "register-native:") + id);
  const attempt = registration(actor, row.scope);
  if (bind) {
    await bindNative(s, attempt, id, nonce, signature);
    return { accepted: true };
  }
  await verifyNative(key, nonce, signature);
  pending(s, attempt, nonce, row.purpose);
  // Keep the signed review private and subject to the original challenge expiry and sweep.
  const review = randomId();
  s.sql.exec(
    "UPDATE verification_challenges SET scope=? WHERE nonce=?",
    JSON.stringify({ key, signature, review }),
    nonce,
  );
  return { review };
}

function html(body: string, scriptNonce: string) {
  return new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Kitshn device</title>' +
      body,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${scriptNonce}'; frame-ancestors 'none'; base-uri 'none'; connect-src 'self'; script-src 'nonce-${scriptNonce}'`,
      },
    },
  );
}
export async function desktop(runtime: Transport, token: string, review: string, confirm: boolean) {
  const { sessions: s, bindings } = runtime;
  wellFormed(/^[\w-]{43}$/.test(review));
  const row = s.sql
    .exec<Challenge>(
      `SELECT * FROM verification_challenges WHERE attempt='registration'
    AND purpose LIKE 'register-native:%' AND json_extract(scope,'$.review')=?`,
      review,
    )
    .toArray()[0];
  allow(row, { reason: "verification-expired" });
  const { key, signature } = JSON.parse(row.scope) as { key: NativeKey; signature: string };
  const id = fingerprint(key);
  const actor = s.current(row.session);
  const attempt = registration(actor, row.scope);
  const evidence = await s.passkey(token, actor.id);
  pending(s, attempt, row.nonce, `register-native:${id}`);
  if (!confirm) {
    const nonce = randomId();
    return html(
      `<style nonce="${nonce}">code{overflow-wrap:anywhere}</style><h1>Trust this desktop?</h1><p>${escapeHtml(evidence.email)} on ${escapeHtml(s.auth.origin)}</p>
      <p>Compare this fingerprint with the one in Kitshn Desktop.</p><code>${id}</code>
      <p>This key can verify actions after sign-in. Kitshn cannot verify the hardware or how the device unlocks the key.</p>
      <button>Trust matching key</button><p role="status"></p>
      <script nonce="${nonce}">document.querySelector('button').onclick=async function(){
        this.disabled=true;
        let says='Could not confirm enrollment. Check Desktop before retrying.';
        try {const r=await fetch(location.pathname,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify({review:'${review}'})});const a=await r.json();if(r.ok&&a.accepted===true)says='Device enrolled. Return to Desktop.';else if(a.error&&a.error.message)says=a.error.message+(a.error.next?' '+a.error.next:'')}catch{}
        document.querySelector('[role=status]').textContent=says;
      }</script>`,
      nonce,
    );
  }
  await enrollNative(
    s,
    {
      attempt,
      nonce: row.nonce,
      passkeyToken: token,
      accept: (actual) =>
        actual === id && bindings.authorizeKey?.(s.current(actor.id), "register", actual) === true,
    },
    key,
    signature,
  );
  return Response.json({ accepted: true }, { headers: { "Cache-Control": "no-store" } });
}
export function browserRegistration(
  runtime: Transport,
  actor: Session,
  token: string,
  nonce: string,
  credential: unknown,
) {
  const { sessions: s, bindings } = runtime;
  return enrollBrowser(
    s,
    {
      attempt: registration(actor, "register-browser"),
      nonce,
      passkeyToken: token,
      accept: (id) => bindings.authorizeKey?.(s.current(actor.id), "register", id) === true,
    },
    browserVerifier,
    credential,
  );
}
