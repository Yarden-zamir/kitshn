// A login provider (OpenID Connect) for the test account alone: whoever knows the key of a run signs in as the person
// that they name. Cloudflare Access asks it like any other provider, so a run needs no mailbox and no person. It is a
// Worker of its own, and each run gets new keys (`addLogin` of test-account.ts).
const text = new TextEncoder();
const base64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(
    /[+/=]/g,
    (c) => ({ "+": "-", "/": "_" })[c] ?? "",
  );
const json = (value) => base64url(text.encode(JSON.stringify(value)));
const read = (part) => JSON.parse(atob(part.replaceAll("-", "+").replaceAll("_", "/")));
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const keyOf = (jwk, use) => crypto.subtle.importKey("jwk", jwk, RSA, false, [use]);
const publicOf = ({ kty, n, e }) => ({ kty, n, e });
const PAGE = `<!doctype html><title>Login of a test of kitshn</title><form method="post">
<input name="email" aria-label="Email"><input name="key" type="password" aria-label="Key"><button>Sign in</button></form>`;
const no = (status, why) => new Response(why, { status });

async function sign(key, claims) {
  const body = `${json({ alg: "RS256", kid: "test" })}.${json(claims)}`;
  return `${body}.${base64url(await crypto.subtle.sign(RSA, await keyOf(key, "sign"), text.encode(body)))}`;
}
async function claimsOf(key, token) {
  const [head, claims, seal] = String(token).split(".");
  const bytes = Uint8Array.from(atob((seal ?? "").replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
  const good = await crypto.subtle.verify(
    RSA,
    await keyOf(publicOf(key), "verify"),
    bytes,
    text.encode(`${head}.${claims}`),
  );
  return good && read(claims).exp > Date.now() / 1000 ? read(claims) : null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = JSON.parse(env.SIGNING_KEY);
    const now = Math.floor(Date.now() / 1000);
    if (url.pathname === "/certs")
      return Response.json({ keys: [{ ...publicOf(key), kid: "test", alg: "RS256", use: "sig" }] });
    if (url.pathname === "/authorize") {
      const to = url.searchParams.get("redirect_uri");
      if (to !== env.CALLBACK || url.searchParams.get("client_id") !== "kitshn-test")
        return no(400, "Another application.");
      if (request.method !== "POST")
        return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
      // The browser of the run fills this in. Without the key of the run this page lets nobody in.
      const form = new URLSearchParams(await request.text());
      if (form.get("key") !== env.RUN_KEY) return no(403, "This login is only for the tests of kitshn.");
      const email = form.get("email") ?? "";
      // Made-up people only, also if the key of a run gets out.
      if (!/^[a-z]+@example\.com$/.test(email)) return no(403, "Only people of example.com.");
      const back = new URL(to);
      const nonce = url.searchParams.get("nonce") ?? undefined;
      back.searchParams.set("code", await sign(key, { use: "code", email, nonce, exp: now + 60 }));
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      return Response.redirect(back.href, 303);
    }
    if (url.pathname === "/token" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      const basic = atob((request.headers.get("authorization") ?? "").replace(/^Basic /, "")).split(":")[1];
      if ((form.get("client_secret") ?? decodeURIComponent(basic ?? "")) !== env.CLIENT_SECRET)
        return no(401, "Wrong client.");
      const code = await claimsOf(key, form.get("code")).catch(() => null);
      if (code?.use !== "code") return no(400, "Wrong code.");
      const { email, nonce } = code;
      const claims = {
        iss: url.origin,
        aud: "kitshn-test",
        sub: email,
        email,
        nonce,
        iat: now,
        exp: now + 300,
      };
      return Response.json({
        access_token: code.email,
        token_type: "Bearer",
        expires_in: 300,
        id_token: await sign(key, claims),
      });
    }
    return no(404, "not found");
  },
};
