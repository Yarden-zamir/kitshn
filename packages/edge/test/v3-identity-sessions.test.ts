import { trackSql } from "../src/v3/db/cost.ts";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, base64url, createRemoteJWKSet, errors, exportJWK, generateKeyPair } from "jose";
import { expect, it, vi } from "vitest";
import type { V3Env } from "../src/v3/worker.ts";
import { identitySchema } from "../src/v3/db/identity-schema.ts";
import { digest, Refused, Sessions, type Authority } from "../src/v3/identity/session.ts";
import { issue, pending } from "../src/v3/identity/challenge.ts";
import {
  bindNative,
  enrollNative,
  enrollBrowser,
  fingerprint,
  type NativeKey,
  type BrowserVerifier,
} from "../src/v3/identity/enrollment.ts";
import {
  reusableProof,
  prove,
  consumeProof,
  checkProof,
  type Verification,
} from "../src/v3/identity/proof.ts";

async function fixture(storage: DurableObjectStorage) {
  for (const statement of identitySchema) storage.sql.exec(statement);
  const time = { now: 1800000000000, cutoff: 0, version: "1", policy: true, trusted: 0 };
  const keys = await generateKeyPair("RS256");
  const auth: Authority = {
    issuer: "https://team.example.com",
    installation: "home",
    origin: "https://home.example.com",
    adminAudience: "admin",
    passkeyAudience: "step",
    keys: async () => keys.publicKey,
    person: (email, issued) =>
      issued >= time.cutoff && ["a@example.com", "b@example.com"].includes(email)
        ? { member: email[0]!, generation: "original" }
        : null,
    trustVersion: () => time.version,
    passkeyPolicyConfirmed: () => time.policy,
    passkeyTrustedFrom: () => time.trusted,
  };
  const restart = () => new Sessions(storage, auth, () => time.now);
  const s = restart();
  const token = (aud = "admin", email = "A@example.com", seconds = aud === "admin" ? 3600 : 600) =>
    new SignJWT({ email })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(auth.issuer)
      .setAudience(aud)
      .setJti(crypto.randomUUID())
      .setIssuedAt(time.now / 1000)
      .setExpirationTime(time.now / 1000 + seconds)
      .sign(keys.privateKey);
  const login = await token();
  const client = await s.authenticate(login);
  const attempt: Verification = {
    session: client.session.id,
    attempt: "reserved",
    scope: "effects+row",
    deadline: time.now + 1200000,
    methods: ["native", "browser", "access"],
    maxAgeMs: 0,
  };
  return { s, restart, time, token, login, client, attempt };
}
function test(name: string, body: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  it(name, async () => {
    const stub = (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (_, state) => body(await fixture(state.storage)));
  });
}
async function native(algorithm: NativeKey["algorithm"]) {
  const keys = await generateKeyPair(algorithm, { extractable: true });
  const spki = (await crypto.subtle.exportKey("spki", keys.publicKey)) as ArrayBuffer;
  const key = { algorithm, spki: base64url.encode(new Uint8Array(spki)) };
  const sign = async (nonce: string) =>
    base64url.encode(
      new Uint8Array(
        await crypto.subtle.sign(
          { name: algorithm === "ES256" ? "ECDSA" : "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          keys.privateKey,
          base64url.decode(nonce),
        ),
      ),
    );
  return { key, sign, id: fingerprint(key) };
}
test("rotation rolls back with the parent, retires the previous digest only on that handle and survives restart", async ({
  s,
  restart,
  client,
  login,
  token,
  attempt,
}) => {
  const { nonce } = issue(s, attempt, "access");
  const other = await s.authenticate(login);
  expect(other.session.id).not.toBe(client.session.id);
  await expect(s.authenticate(login, "chosen")).rejects.toThrow();
  await expect(s.authenticate(await token("admin", "b@example.com"), client.handle!)).rejects.toThrow();
  const next = await token();
  await expect(
    s.authenticate(next, client.handle!, () => {
      throw new Error("interrupted");
    }),
  ).rejects.toThrow();
  expect(pending(restart(), attempt, nonce, "access").login.member).toBe("a");
  let rotations = 0;
  const rotate = () =>
    s.authenticate(next, client.handle!, (session) => {
      rotations++;
      issue(s, { ...attempt, session: session.id, attempt: "replacement" }, "access");
    });
  const rotated = await Promise.all([rotate(), rotate()]);
  expect(rotations).toBe(1);
  expect(rotated[0].session.id).toBe(rotated[1].session.id);
  // What it began goes on, and the old assertion does not come back.
  expect(rotated[0].session.id).toBe(client.session.id);
  expect(pending(restart(), attempt, nonce, "access").login.member).toBe("a");
  await expect(s.authenticate(login, client.handle!)).rejects.toThrow();
  expect(s.live(other.session.id).member).toBe("a");
  await s.signOut(login);
  expect(() => restart().live(other.session.id)).toThrow();
  await expect(s.authenticate(login)).rejects.toThrow();
  expect(s.live(rotated[0].session.id).member).toBe("a");
});
test("Access requires the protected audience, same leaf and confirmed policy, never refreshes or implies fresh UV", async ({
  s,
  attempt,
  login,
  token,
  time,
  restart,
}) => {
  const { nonce } = issue(s, attempt, "access");
  const step = await token("step");
  const a = { ...attempt, maxAgeMs: 600000 };
  let id = "";
  const answer = (token: string, v = a) =>
    prove(s, v, nonce, { method: "access", token }, (value) => {
      id = value;
      return true;
    });
  for (const bad of [
    login,
    await token("step", "b@example.com"),
    await token("step", "a@example.com", 601),
    step + "x",
  ]) {
    await expect(answer(bad)).rejects.toThrow();
  }
  await expect(answer(step, attempt)).rejects.toThrow();
  await expect(answer(step, { ...a, maxAgeMs: 60000 })).rejects.toThrow();
  time.policy = false;
  await expect(answer(step)).rejects.toThrow();
  time.policy = true;
  time.now += 60000;
  await answer(step);
  expect(checkProof(restart(), a, id).expires).toBe(time.now + 540000);
  await expect(answer(step)).rejects.toThrow();
  time.policy = false;
  expect(() => checkProof(s, a, id)).toThrow();
  time.policy = true;
  time.now += 540000;
  expect(() => checkProof(s, a, id)).toThrow();
  s.sweep();
  expect(s.nextExpiry()).toBe(time.now + 3000000);
});
test("a passkey login from before the time that kitshn trusts proves nothing, in a new proof, an old one and for a device", async ({
  s,
  attempt,
  token,
  time,
}) => {
  const a = { ...attempt, maxAgeMs: 600000 };
  let id = "";
  const answer = (nonce: string, token: string) =>
    prove(s, a, nonce, { method: "access", token }, (value) => {
      id = value;
      return true;
    });
  const early = await token("step");
  await answer(issue(s, a, "access").nonce, early);
  expect(checkProof(s, a, id)).toBeTruthy();
  time.now += 60000;
  // While no login counts, and later for one from that time.
  for (const trusted of [Infinity, time.now]) {
    time.trusted = trusted;
    expect(() => checkProof(s, a, id)).toThrow();
    await expect(answer(issue(s, a, "access").nonce, early)).rejects.toThrow();
    // Both ways to trust a device start with this.
    await expect(s.passkey(early, attempt.session)).rejects.toThrow();
  }
  const late = await token("step");
  await expect(s.passkey(late, attempt.session)).resolves.toBeTruthy();
  await answer(issue(s, a, "access").nonce, late);
  expect(checkProof(s, a, id)).toBeTruthy();
});
for (const alg of ["ES256", "RS256"] as const) {
  test(
    alg + " enrollment binds the reviewed key, consumes once and rejects a stale or unrelated verifier",
    async ({ s, restart, attempt, login, token }) => {
      const { key, sign, id } = await native(alg);
      const other = await native("ES256");
      const { nonce } = issue(s, attempt, `register-native:${id}`);
      const e = {
        nonce,
        attempt,
        passkeyToken: await token("step"),
        accept: (value: string) => value === id,
      };
      const signature = await sign(nonce);
      await expect(enrollNative(s, { ...e, passkeyToken: login }, key, signature)).rejects.toThrow();
      await expect(enrollNative(s, e, other.key, await other.sign(nonce))).rejects.toThrow();
      await expect(enrollNative(s, e, key, await other.sign(nonce))).rejects.toThrow();
      await expect(enrollNative(s, { ...e, accept: () => false }, key, signature)).rejects.toThrow();
      expect(await enrollNative(restart(), e, key, signature)).toBe(id);
      await expect(enrollNative(s, e, key, signature)).rejects.toThrow();
      const action = { ...attempt, attempt: "action" };
      const challenge = issue(s, action, `key:${id}`);
      const evidence = {
        method: "native" as const,
        verifierSession: attempt.session,
        keyId: id,
        signature: await sign(challenge.nonce),
      };
      let proof = "";
      const record = (value: string) => {
        proof = value;
        return true;
      };
      await expect(prove(s, action, challenge.nonce, { ...evidence, signature }, record)).rejects.toThrow();
      const reconnect = await s.authenticate(login);
      await expect(
        prove(s, action, challenge.nonce, { ...evidence, verifierSession: reconnect.session.id }, record),
      ).rejects.toThrow();
      const reconnectAttempt = { ...attempt, session: reconnect.session.id };
      const binding = issue(s, reconnectAttempt, ("bind:" + id) as `bind:${string}`);
      await expect(bindNative(s, reconnectAttempt, id, binding.nonce, evidence.signature)).rejects.toThrow();
      expect(
        (await bindNative(s, reconnectAttempt, id, binding.nonce, await sign(binding.nonce))).device,
      ).toBe(id);
      const race = await Promise.allSettled([
        prove(s, action, challenge.nonce, evidence, record),
        prove(s, action, challenge.nonce, evidence, record),
      ]);
      expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const second = await s.authenticate(login);
      expect(() => checkProof(s, { ...action, session: second.session.id }, proof)).toThrow();
      expect(() => checkProof(s, { ...action, scope: "other" }, proof)).toThrow();
      expect(() => checkProof(s, { ...action, attempt: "other" }, proof)).toThrow();
      expect(() =>
        s.store.transactionSync(() => {
          consumeProof(s, action, proof);
          throw new Error("rollback");
        }),
      ).toThrow();
      consumeProof(restart(), action, proof);
      expect(() => consumeProof(s, action, proof)).toThrow();
      const cli = { ...action, session: second.session.id, maxAgeMs: 60000 };
      const remote = issue(s, cli, `key:${id}`);
      await prove(s, cli, remote.nonce, { ...evidence, signature: await sign(remote.nonce) }, record);
      expect(reusableProof(s, cli)?.id).toBe(proof);
      expect(reusableProof(s, { ...cli, session: action.session })).toBeNull();
      const pending = issue(s, action, `key:${id}`);
      s.revokeKey(second.session.id, id);
      expect(reusableProof(s, cli)).toBeNull();
      expect(() => restart().live(action.session)).toThrow();
      await expect(
        prove(s, action, pending.nonce, { ...evidence, signature: await sign(pending.nonce) }, record),
      ).rejects.toThrow();
    },
  );
}
test("browser adapter pins the RP and origin, checks counters, rejects stale commits and caps reuse at issuance", async ({
  s,
  restart,
  attempt,
  token,
  time,
}) => {
  const registration = issue(s, attempt, "register-browser");
  let count = 1;
  const adapter: BrowserVerifier = {
    async register(expected) {
      expect(expected).toEqual({
        rpId: "home.example.com",
        origin: "https://home.example.com",
        challenge: registration.nonce,
      });
      return { material: "credential", credentialId: "id", counter: 1 };
    },
    async assert(expected, material, response) {
      expect(expected.challenge).toBe(response);
      expect(material).toBe("credential");
      return count;
    },
  };
  const id = await enrollBrowser(
    s,
    { attempt, nonce: registration.nonce, passkeyToken: await token("step"), accept: () => true },
    adapter,
    {},
  );
  const a = { ...attempt, maxAgeMs: 60000 };
  const { nonce } = issue(s, a, `key:${id}`);
  const answer = (record: (proof: string) => boolean) =>
    prove(
      s,
      a,
      nonce,
      { method: "browser", verifierSession: attempt.session, keyId: id, adapter, response: nonce },
      record,
    );
  await expect(answer(() => true)).rejects.toThrow();
  count++;
  await expect(answer(() => false)).rejects.toThrow();
  let proof = "";
  time.now += 10000;
  await answer((p) => {
    proof = p;
    return true;
  });
  const retry = { ...a, attempt: "other" };
  expect(reusableProof(s, retry)?.id).toBe(proof);
  expect(checkProof(restart(), retry, proof).expires).toBe(time.now + 50000);
  expect(() => checkProof(s, attempt, proof)).toThrow();
  expect(() => checkProof(s, { ...retry, maxAgeMs: 10000 }, proof)).toThrow();
  const next = issue(s, retry, `key:${id}`);
  await expect(
    prove(
      s,
      retry,
      next.nonce,
      {
        method: "browser",
        verifierSession: attempt.session,
        keyId: id,
        response: next.nonce,
        adapter: {
          ...adapter,
          async assert() {
            s.revokeKey(a.session, id);
            return 3;
          },
        },
      },
      () => true,
    ),
  ).rejects.toThrow();
  expect(() => checkProof(s, a, proof)).toThrow();
});
test("expired challenges, cutoff and trust changes invalidate durable state without waiting for cleanup", async ({
  s,
  restart,
  attempt,
  time,
  login,
  client,
}) => {
  const { nonce } = issue(s, attempt, "access");
  time.now += 120000;
  expect(() => pending(restart(), attempt, nonce, "access")).toThrow();
  time.cutoff = time.now;
  expect(() => s.live(attempt.session)).toThrow();
  await expect(s.authenticate(login)).rejects.toThrow();
  time.cutoff = 0;
  time.version = "2";
  await expect(s.authenticate(login, client.handle!)).rejects.toThrow();
  expect(() => restart().live(attempt.session)).toThrow();
  time.now += 3600000;
  s.sweep();
  expect(s.nextExpiry()).toBeNull();
});

it("persists challenges and digest logout across Durable Object eviction", async () => {
  const stub = (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID());
  const { login, attempt, nonce } = await runInDurableObject(stub, async (_, state) => {
    const { s, login, attempt } = await fixture(state.storage);
    const challenge = issue(s, attempt, "access");
    expect(issue(s, attempt, "access")).toEqual(challenge);
    await s.signOut(login);
    return { login, attempt, nonce: challenge.nonce };
  });
  await evictDurableObject(stub);
  await runInDurableObject(stub, (_, state) => {
    const sql = state.storage.sql;
    expect(sql.exec("SELECT session FROM verification_challenges WHERE nonce=?", nonce).one().session).toBe(
      attempt.session,
    );
    expect(sql.exec("SELECT digest FROM auth_signouts").one().digest).toBe(digest(login));
  });
});

test("unchanged authentication writes nothing and rotation and cleanup stay bounded", async ({
  s,
  client,
  login,
  time,
  token,
  attempt,
}) => {
  const measured = trackSql(s.sql);
  const tracked = new Sessions(
    { sql: measured.sql, transactionSync: (fn) => s.store.transactionSync(fn) },
    s.auth,
    s.now,
  );
  await tracked.authenticate(login, client.handle!);
  expect(measured.cost().rowsWritten).toBe(0);
  await tracked.authenticate(await token(), client.handle!, (session) => {
    issue(tracked, { ...attempt, session: session.id }, "access");
  });
  const rotation = measured.cost().rowsWritten;
  time.now += 3600000;
  tracked.sweep();
  const cleanup = measured.cost().rowsWritten - rotation;
  expect(rotation).toBeLessThanOrEqual(11);
  expect(cleanup).toBeLessThanOrEqual(3);
  expect(tracked.nextExpiry()).toBeNull();
});

test("method switches rotate the nonce and short verification windows can immediately retry", async ({
  s,
  attempt,
  time,
  token,
}) => {
  const { key, sign, id } = await native("ES256");
  const { nonce } = issue(s, attempt, `register-native:${id}`);
  await enrollNative(
    s,
    { attempt, nonce, passkeyToken: await token("step"), accept: () => true },
    key,
    await sign(nonce),
  );
  const a = { ...attempt, maxAgeMs: 60_000 };
  const first = issue(s, a, `key:${id}`);
  const switched = issue(s, a, "access");
  expect(switched.nonce).not.toBe(first.nonce);
  expect(() => pending(s, a, first.nonce, `key:${id}`)).toThrow();
  const next = issue(s, a, `key:${id}`);
  expect(next.expires).toBe(time.now + 60_000);
  time.now = next.expires;
  expect(issue(s, a, `key:${id}`).nonce).not.toBe(next.nonce);
});

test("reusable verification survives the first request deadline without extending the original proof", async ({
  s,
  attempt,
  time,
  token,
}) => {
  const a = { ...attempt, maxAgeMs: 600_000, deadline: time.now + 60_000 };
  const { nonce } = issue(s, a, "access");
  await prove(s, a, nonce, { method: "access", token: await token("step") }, () => true);
  time.now += 61_000;
  expect(reusableProof(s, a)).toBeNull();
  expect(reusableProof(s, { ...attempt, maxAgeMs: 3600000, attempt: "second" })?.expires).toBe(
    time.now + 539_000,
  );
});

test("renewed authority can re-enroll the same key with fresh proof, while current revocation persists", async ({
  s,
  attempt,
  time,
  token,
}) => {
  const { key, sign, id } = await native("ES256");
  async function enroll() {
    const login = await s.authenticate(await token());
    const next = { ...attempt, session: login.session.id };
    const { nonce } = issue(s, next, `register-native:${id}`);
    await enrollNative(
      s,
      { attempt: next, nonce, passkeyToken: await token("step"), accept: () => true },
      key,
      await sign(nonce),
    );
    return login.session.id;
  }
  const old = await enroll();
  time.version = "next";
  const fresh = await enroll();
  expect(() => s.current(old)).toThrow();
  s.revokeKey(fresh, id);
  await expect(enroll()).rejects.toThrow();
});
test("only a wrong token signs a person out, never keys that did not load", async ({ s, login, token }) => {
  const other = await generateKeyPair("RS256");
  const published = { keys: [{ ...(await exportJWK(other.publicKey)), alg: "RS256", kid: "other" }] };
  // Each try gets its own key loader, because a loader keeps what it loaded.
  const attempt = async (assertion: string, answer: () => Promise<Response>) => {
    const fetching = vi.spyOn(globalThis, "fetch").mockImplementation(answer);
    const keys = createRemoteJWKSet(new URL("https://team.example.com/cdn-cgi/access/certs"));
    try {
      const sessions = new Sessions(s.store, { ...s.auth, keys }, s.now);
      return await sessions.authenticate(assertion).then(
        () => "in",
        (error: unknown) => (error instanceof Refused ? error.refusal.reason : "unknown"),
      );
    } finally {
      fetching.mockRestore();
    }
  };
  for (const outage of [
    async () => new Response(null, { status: 503 }),
    async () => new Response("<html>", { status: 200 }),
    async () => Response.json({ nothing: true }),
    async () => Promise.reject(new errors.JWKSTimeout()),
    async () => Promise.reject(new TypeError("network")),
  ])
    expect(await attempt(login, outage)).toBe("unknown");
  const loaded = async () => Response.json(published);
  // Signed by somebody else, expired, for another app, and no token at all.
  for (const wrong of [login, await token("admin", "a@example.com", -1), await token("other"), "a.b.c"])
    expect(await attempt(wrong, loaded)).toBe("signed-out");
  for (const wrong of [await token("admin", "a@example.com", -1), await token("other")])
    await expect(s.authenticate(wrong)).rejects.toMatchObject({ refusal: { reason: "signed-out" } });
});
