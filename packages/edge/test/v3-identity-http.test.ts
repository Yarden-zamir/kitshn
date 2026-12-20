import { runInDurableObject } from "cloudflare:test";
import type { Sessions } from "../src/v3/identity/session.ts";
import { issue } from "../src/v3/identity/challenge.ts";
import { prove, type Verification } from "../src/v3/identity/proof.ts";
import { browserVerifier } from "../src/v3/identity/webauthn.ts";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { accessToken, stubAccessCerts, strangerKeys } from "./access.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { putMember } from "../src/v3/db/store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import type { IdentityBindings, RequestTransport } from "../src/v3/identity/transport.ts";
import { fingerprint } from "../src/v3/identity/enrollment.ts";
import { base64url, generateKeyPair } from "jose";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const host = "home.example.com",
  origin = "https://" + host;
const settings = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: host,
  ACCESS_ADMIN_AUD: "admin",
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_PASSKEY_AUD: "step",
};
const email = "a@example.com";
const response = { requestId: "parent", rowId: "row", nonce: "row-nonce", action: "verify" };
async function fixture(state: DurableObjectState) {
  stubAccessCerts();
  migrateV3(state.storage, "activate-identity");
  const sql = state.storage.sql;
  for (const id of ["a", "b"])
    putMember(sql, {
      id,
      kind: "leaf",
      verifier: "person",
      externalId: id + "@example.com",
      body: { name: id },
    });
  const policy = {
    generation: "one",
    confirmed: true,
    accept: true,
    recorded: "",
    enabled: true,
    dispatch: false,
    origin: "",
    requests: true,
    due: null as number | null,
  };
  const adapter = (sessions: Sessions): RequestTransport => ({
    list: () => [],
    actions(actor) {
      function binding(r: { nonce: string }, code?: string): Verification {
        if (r.nonce !== "row-nonce" || code !== "3192") throw Error();
        return {
          session: policy.origin || actor.id,
          attempt: "reserved",
          scope: "effects",
          deadline: Date.now() + 60000,
          methods: ["native", "browser", "access"],
          maxAgeMs: 600000,
        };
      }
      return {
        answer: (r) => r.action === "approve" && r.nonce === "row-nonce",
        answerRequirements: () => [],
        issueProof: (r, m, _, code) =>
          issue(sessions, binding(r, code), m === "access" ? "access" : `key:${m.keyId}`),
        submitProof: async (r, nonce, e, _, code) =>
          prove(
            sessions,
            binding(r, code),
            nonce,
            e.method === "access"
              ? e
              : e.method === "native"
                ? { ...e, verifierSession: actor.id }
                : { ...e, verifierSession: actor.id, adapter: browserVerifier },
            (id) => {
              if (!policy.accept) return false;
              policy.recorded = id;
              return true;
            },
          ),
        signedChallenge: () => null,
        attest: async () => false,
      };
    },
    nextDue: () => policy.due,
    sweep() {
      policy.due = null;
    },
  });
  class Map extends ProductionKitshnV3 {
    protected override identityActivation() {
      return policy.enabled
        ? ({
            installation: "home",
            generation: () => policy.generation,
            passkeyPolicyConfirmed: () => policy.confirmed,
            authorizeKey: () => policy.accept,
            ...(policy.dispatch
              ? {
                  dispatch: async (s, actor, caller, name) => ({
                    events: [],
                    result: {
                      ok: true as const,
                      data: { member: s.current(actor.id).member, caller: caller.memberId, name },
                    },
                  }),
                }
              : {}),
            ...(policy.requests ? { requests: adapter } : {}),
          } satisfies Partial<IdentityBindings>)
        : null;
    }
  }
  const map = new Map(state, settings);
  const bindings = { ...settings, KITSHN: { getByName: () => map } as unknown as V3Env["KITSHN"] };
  const token = await accessToken("admin", { email });
  const proof = await accessToken("step", { email });
  const call = async (
    path: string,
    data: unknown = {},
    headers: Record<string, string> = {},
    jwt = token,
  ) => {
    const url = origin + (path.startsWith("/") ? path : "/api/identity/" + path);
    const request = new Request(url, {
      headers: { "content-type": "application/json", "cf-access-jwt-assertion": jwt, ...headers },
      ...(data === null ? { method: "GET" } : { method: "POST", body: JSON.stringify(data) }),
    });
    return worker.fetch(request, bindings);
  };
  const login = async () => {
    const r = await call("capabilities", { version: 1 });
    expect(r.status).toBe(200);
    return { "Kitshn-Login": (await r.json<{ handle: string }>()).handle };
  };
  return { call, login, policy, token, proof, sql, map, state };
}
function scenario(name: string, test: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  it(name, () =>
    runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, state) =>
      test(await fixture(state)),
    ),
  );
}
scenario(
  "requires signed Access, exact audience, origin and durable membership",
  async ({ call, login, policy, proof }) => {
    policy.enabled = false;
    expect((await call("capabilities", { version: 1 })).status).toBe(404);
    policy.enabled = true;
    for (const invalid of [
      proof,
      await accessToken("admin", { email }, { key: strangerKeys.privateKey }),
      await accessToken("admin", { common_name: "a" }),
      await accessToken("admin", { email: "unknown@example.com" }),
    ]) {
      expect((await call("capabilities", { version: 1 }, {}, invalid)).ok).toBe(false);
    }
    const h = await login();
    expect((await call("refresh", {}, h)).status).toBe(200);
    expect((await call("refresh", {}, { ...h, origin })).status).toBe(403);
    expect(
      (await call("refresh", {}, h, await accessToken("admin", { email: "b@example.com" }))).status,
    ).toBe(403);
    policy.requests = false;
    expect((await call("inbox", {}, h)).status).toBe(409);
    policy.generation = "two";
    expect((await call("refresh", {}, h)).status).toBe(403);
  },
);
scenario(
  "browser cookie isolation, separate passkey audience and atomic proof handoff",
  async ({ call, proof, policy, sql, login }) => {
    await login();
    policy.origin = sql.exec<{ id: string }>("SELECT id FROM auth_sessions").one().id;
    const browser = await call("capabilities", { version: 1 }, { origin });
    expect(await browser.json()).not.toHaveProperty("handle");
    const cookie = browser.headers.get("set-cookie")!;
    expect(cookie).toContain("Secure; HttpOnly; SameSite=Strict");
    const h = { cookie: cookie.split(";")[0]!, origin };
    expect((await call("refresh", {}, { ...h, origin: "https://sibling.example.com" })).status).toBe(403);
    const selection = { purpose: "access", response, code: "3192" };
    expect((await call("challenge", { ...selection, code: "bad" }, h)).status).toBe(409);
    const { nonce } = await (await call("challenge", selection, h)).json<{ nonce: string }>();
    expect(nonce).toBeTruthy();
    const post = (jwt: string) => call("/op/passkey/identity/respond", { ...selection, nonce }, h, jwt);
    expect((await post(await accessToken("step", { email: "b@example.com" }))).status).toBe(403);
    policy.confirmed = false;
    expect((await post(proof)).status).toBe(403);
    policy.confirmed = true;
    policy.accept = false;
    expect((await post(proof)).status).toBe(409);
    expect(sql.exec("SELECT * FROM verification_proofs").toArray()).toHaveLength(0);
    policy.accept = true;
    expect(await (await post(proof)).json()).toEqual({ accepted: true });
    expect(
      sql.exec("SELECT session FROM verification_proofs WHERE id=?", policy.recorded).one().session,
    ).toBe(policy.origin);
    expect((await post(proof)).status).toBe(409);
  },
);
scenario(
  "independent native key confirmation, possession, replay and revocation",
  async ({ call, login, proof }) => {
    const h = await login();
    const keys = await generateKeyPair("ES256", { extractable: true });
    const spki = (await crypto.subtle.exportKey("spki", keys.publicKey)) as ArrayBuffer;
    const key = { algorithm: "ES256" as const, spki: base64url.encode(new Uint8Array(spki)) };
    const id = fingerprint(key);
    const sign = async (purpose: string, headers: Record<string, string>, verify = false) => {
      const data = { purpose, response: verify ? response : null, code: "3192" };
      const { nonce } = await (await call("challenge", { ...data, key }, headers)).json<{ nonce: string }>();
      expect(nonce).toBeTruthy();
      const signature = base64url.encode(
        new Uint8Array(
          await crypto.subtle.sign(
            { name: "ECDSA", hash: "SHA-256" },
            keys.privateKey,
            base64url.decode(nonce),
          ),
        ),
      );
      return { ...data, nonce, signature };
    };
    const registration = await sign("register-native:" + id, h);
    const { review } = await (await call("enroll", registration, h)).json<{ review: string }>();
    const url = "/op/passkey/identity/desktop";
    expect(await (await call(url + "?review=" + review, null, {}, proof)).text()).toContain(id);
    expect(
      (await call(url, { review }, { origin }, await accessToken("step", { email: "b@example.com" }))).ok,
    ).toBe(false);
    expect((await call(url, { review }, { origin }, proof)).status).toBe(200);
    expect((await call(url, { review }, { origin }, proof)).ok).toBe(false);
    const second = await login();
    expect((await call("bind", await sign("bind:" + id, second), second)).ok).toBe(true);
    const signed = await sign("key:" + id, second, true);
    expect(await (await call("respond", signed, second)).json()).toEqual({ accepted: true });
    expect((await call("respond", signed, second)).ok).toBe(false);
    expect((await call("revoke", { kind: "devices", target: id }, h)).ok).toBe(true);
    expect((await call("refresh", {}, second)).status).toBe(403);
  },
);
scenario(
  "logout blocks the token across handles, including retries after a lost reply",
  async ({ call, login }) => {
    const first = await login(),
      second = await login();
    for (let i = 0; i < 2; i++)
      expect(await (await call("logout", {}, first)).json()).toEqual({ accepted: true });
    expect((await call("inbox", {}, second)).status).toBe(403);
    expect((await call("capabilities", { version: 1 })).status).toBe(403);
  },
);
scenario("authenticated socket sends only a hint and closes when its login ends", async ({ call, login }) => {
  const h = await login();
  const socket = (await call("events", null, { ...h, upgrade: "websocket" })).webSocket!;
  socket.accept();
  const message = new Promise((resolve) => socket.addEventListener("message", (e) => resolve(e.data)));
  expect((await call("respond", { response: { ...response, action: "approve" } }, h)).ok).toBe(true);
  expect(await message).toBe('{"type":"changed"}');
  const closed = new Promise((resolve) => socket.addEventListener("close", (e) => resolve(e.code)));
  await call("logout", {}, h);
  expect(await closed).toBe(4001);
});
scenario(
  "membership cutoff and token rotation retire the previously active login",
  async ({ call, login, sql }) => {
    const h = await login();
    const before = sql.exec("SELECT id FROM auth_sessions").one().id;
    const fresh = await accessToken("admin", { email }, { expiresAt: Math.floor(Date.now() / 1000) + 360 });
    expect((await call("refresh", {}, h, fresh)).ok).toBe(true);
    expect(sql.exec("SELECT id FROM auth_sessions WHERE active=1").one().id).not.toBe(before);
    expect((await call("refresh", {}, h)).ok).toBe(false);
    sql.exec("INSERT OR REPLACE INTO meta VALUES('signed_out_at',?)", String(Date.now() + 1000));
    expect((await call("refresh", {}, h, fresh)).ok).toBe(false);
  },
);
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest();
const enc = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const rpId = "home.example.com";
const ceremony = { origin, rpId, challenge: "" };
const id = randomBytes(32);
const common = { type: "public-key", id: enc(id), rawId: enc(id), clientExtensionResults: {} };
const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const jwk = key.publicKey.export({ format: "jwk" });
const cose = isoCBOR.encode(
  new Map<number, number | Uint8Array>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, new Uint8Array(Buffer.from(jwk.x!, "base64url"))],
    [-3, new Uint8Array(Buffer.from(jwk.y!, "base64url"))],
  ]),
);
const client = (type: string, crossOrigin = false) =>
  Buffer.from(JSON.stringify({ ...ceremony, type, crossOrigin }));
function registration(flags = 0x45) {
  const authData = Buffer.concat([
    sha(rpId),
    Buffer.from([flags]),
    Buffer.alloc(20),
    Buffer.from([0, id.length]),
    id,
    cose,
  ]);
  const attestationObject = isoCBOR.encode(
    new Map<string, string | Uint8Array | Map<string, string>>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", new Uint8Array(authData)],
    ]),
  );
  return {
    ...common,
    response: { attestationObject: enc(attestationObject), clientDataJSON: enc(client("webauthn.create")) },
  };
}
function assertion(flags = 5, crossOrigin = false) {
  const data = client("webauthn.get", crossOrigin);
  const auth = Buffer.concat([sha(rpId), Buffer.from([flags, 0, 0, 0, 1])]);
  const signature = sign("sha256", Buffer.concat([auth, sha(data)]), key.privateKey);
  return {
    ...common,
    response: { signature: enc(signature), clientDataJSON: enc(data), authenticatorData: enc(auth) },
  };
}
scenario(
  "WebAuthn enrollment and verification require the exact nonce, signature and UV",
  async ({ call, proof }) => {
    const browser = await call("capabilities", { version: 1 }, { origin });
    const h = { cookie: browser.headers.get("set-cookie")!.split(";")[0]!, origin };
    const challenge = async (data: unknown) =>
      (await (await call("challenge", data, h)).json<{ nonce: string }>()).nonce;
    ceremony.challenge = await challenge({ purpose: "register-browser", response: null });
    const enroll = (credential: unknown) =>
      call("/op/passkey/identity/enroll", { nonce: ceremony.challenge, credential }, h, proof);
    expect((await enroll(registration(0x41))).ok).toBe(false);
    const { keyId } = await (await enroll(registration())).json<{ keyId: string }>();
    expect(keyId).toBeTruthy();
    const data = { response, purpose: "key:" + keyId, code: "3192" };
    ceremony.challenge = await challenge(data);
    const submit = (credential: unknown) =>
      call("respond", { ...data, nonce: ceremony.challenge, credential }, h);
    expect((await submit(assertion(1))).ok).toBe(false);
    const signed = assertion();
    expect(await (await submit(signed)).json()).toEqual({ accepted: true });
    expect((await submit(signed)).ok).toBe(false);
  },
);
scenario(
  "the shared alarm sweeps expired logins and due request maintenance",
  async ({ login, map, state, sql, policy }) => {
    policy.due = Date.now() + 30000;
    await login();
    const alarm = await state.storage.getAlarm();
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(policy.due);
    sql.exec("UPDATE auth_sessions SET expires=0");
    policy.due = Date.now() - 1;
    await map.alarm();
    expect(policy.due).toBeNull();
    expect(sql.exec("SELECT id FROM auth_sessions").toArray()).toHaveLength(0);
  },
);
scenario(
  "the inbox never returns private session IDs and scoped revocation excludes the caller",
  async ({ login, call, sql }) => {
    const h = await login();
    const other = await login();
    const inbox = await (await call("inbox", {}, h)).json<{ sessions: { id: string }[] }>();
    expect(inbox.sessions.length).toBe(1);
    for (const row of sql.exec<{ id: string }>("SELECT id FROM auth_sessions"))
      expect(JSON.stringify(inbox)).not.toContain(row.id);
    const data = { kind: "sessions", target: inbox.sessions[0]!.id };
    expect((await call("revoke", data, other)).ok).toBe(false);
    expect((await call("revoke", data, h)).ok).toBe(true);
    expect((await call("refresh", {}, other)).ok).toBe(false);
    expect((await call("refresh", {}, h)).ok).toBe(true);
  },
);
scenario(
  "verified operation opt-in refuses absent dispatch and pins the caller to the login",
  async ({ login, call, policy }) => {
    const h = { ...(await login()), "Kitshn-Identity": "1" };
    const path = "/op/plugins.list";
    expect((await call(path, {}, h)).status).toBe(403);
    policy.dispatch = true;
    expect((await call(path, {}, h, await accessToken("admin", { email: "b@example.com" }))).status).toBe(
      403,
    );
    expect(await (await call(path, {}, h)).json()).toEqual({
      ok: true,
      data: { member: "a", caller: "a", name: "plugins.list" },
    });
  },
);

scenario(
  "a revoked browser handle can still sign out its assertion and clear the cookie",
  async ({ call, sql, policy, proof }) => {
    const start = await call("capabilities", { version: 1 }, { origin });
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    sql.exec("UPDATE auth_sessions SET active=0");
    policy.confirmed = false;
    expect((await call("/op/passkey/identity/logout", {}, { origin, cookie }, proof)).status).toBe(200);
    const out = await call("logout", {}, { origin, cookie });
    expect(out.status).toBe(200);
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await call("capabilities", { version: 1 }, { origin })).status).toBe(403);
    expect(sql.exec("SELECT digest FROM auth_signouts").toArray()).toHaveLength(2);
  },
);
