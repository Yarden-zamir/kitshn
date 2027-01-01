// A login provider (OpenID Connect) for the test account alone: whoever knows the key of a run signs in as the made-up
// person that they name, so a run needs no mailbox. It is a Worker of its own, with new keys for each run (`addLogin` of
// test-account.ts). It remembers nothing: its code is the sealed answer itself, which Access checks with /certs.
const text = new TextEncoder();
const base64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(
    /[+/=]/g,
    (c) => ({ "+": "-", "/": "_" })[c] ?? "",
  );
const json = (value) => base64url(text.encode(JSON.stringify(value)));
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const PAGE = `<!doctype html><title>Login of a test of kitshn</title><form method="post">
<input name="email" aria-label="Email"><input name="key" type="password" aria-label="Key"><button>Sign in</button></form>`;
const no = (status, why) => new Response(why, { status });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = JSON.parse(env.SIGNING_KEY);
    if (url.pathname === "/certs")
      return Response.json({
        keys: [{ kty: key.kty, n: key.n, e: key.e, kid: "test", alg: "RS256", use: "sig" }],
      });
    if (url.pathname === "/authorize") {
      const back = url.searchParams.get("redirect_uri");
      if (back !== env.CALLBACK || url.searchParams.get("client_id") !== "kitshn-test")
        return no(400, "Another application.");
      if (request.method !== "POST")
        return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
      const form = new URLSearchParams(await request.text());
      const email = form.get("email") ?? "";
      // Made-up people only, also if the key of a run gets out.
      if (form.get("key") !== env.RUN_KEY || !/^[a-z]+@example\.com$/.test(email))
        return no(403, "This login is only for the tests of kitshn.");
      const now = Math.floor(Date.now() / 1000);
      const who = { iss: url.origin, aud: "kitshn-test", sub: email, email, iat: now, exp: now + 300 };
      const claims = { ...who, nonce: url.searchParams.get("nonce") ?? undefined };
      const body = `${json({ alg: "RS256", kid: "test" })}.${json(claims)}`;
      const sealer = await crypto.subtle.importKey("jwk", key, RSA, false, ["sign"]);
      const code = `${body}.${base64url(await crypto.subtle.sign(RSA, sealer, text.encode(body)))}`;
      const state = url.searchParams.get("state") ?? "";
      return Response.redirect(`${back}?${new URLSearchParams({ code, state })}`, 303);
    }
    if (url.pathname === "/token" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      const basic = atob((request.headers.get("authorization") ?? "").replace(/^Basic /, "")).split(":")[1];
      if ((form.get("client_secret") ?? decodeURIComponent(basic ?? "")) !== env.CLIENT_SECRET)
        return no(401, "Wrong client.");
      const answer = { access_token: "none", token_type: "Bearer", expires_in: 300 };
      return Response.json({ ...answer, id_token: form.get("code") });
    }
    return no(404, "not found");
  },
};
