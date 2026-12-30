import { issue } from "../src/v3/identity/challenge.ts";
import { enrollBrowser } from "../src/v3/identity/enrollment.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { expect, it } from "vitest";
import { READS, line, type PolicyWire, type RequestAction, type WireRequirement } from "@kitshn/core";
import { classified } from "../src/v3/kernel/asks.ts";
import { M, identity, leaf, onCard, set, wire, world } from "../../core/src/testkit.ts";
import { identitySchema } from "../src/v3/db/identity-schema.ts";
import { REQUEST_SCHEMA } from "../src/v3/db/request-schema.ts";
import { Refused, Sessions } from "../src/v3/identity/session.ts";
import { signedCheckSchema } from "../src/v3/plugins/signed-check.ts";
import { requestAdapter, type Kernel } from "../src/v3/requests/adapter.ts";
import type { Call, Operation } from "../src/v3/requests/planning.ts";
import type { V3Env } from "../src/v3/worker.ts";

const app = onCard("app");
const call: Call = { op: "files.read", argsHash: "input-hmac" };
const approval = (memberId: string) => ({ kind: "approval", memberId: M(memberId), self: true }) as const;
const verify = { kind: "verification", methods: ["access-passkey"], maxAgeMs: null } as const;
const check = {
  kind: "signed-check",
  predicate: "tested",
  subject: "commit",
  parameters: { sha: "123" },
  issuers: ["build"],
} as const;
function grant(id: string, who: string, ...requirements: WireRequirement[]): PolicyWire {
  const { asks: _, needsPasskey: __, ...rest } = wire(id, app, who, { level: "control" });
  return { ...rest, requirements };
}
/** The reason that a call throws, or null. */
const refusal = (call: () => unknown) => {
  try {
    call();
    return null;
  } catch (error) {
    if (error instanceof Refused) return error.refusal.reason;
    throw error;
  }
};

async function fixture(storage: DurableObjectStorage) {
  const { sql } = storage;
  for (const statement of [...identitySchema, ...REQUEST_SCHEMA, ...signedCheckSchema]) sql.exec(statement);
  sql.exec(
    "CREATE TABLE IF NOT EXISTS command_receipts(scope TEXT PRIMARY KEY,id TEXT,op TEXT,binding TEXT,accepted_at INTEGER,outcome TEXT,result TEXT)",
  );
  sql.exec("CREATE TABLE dispatch(id TEXT PRIMARY KEY)");
  sql.exec("CREATE TABLE outbox(message TEXT)");
  const keys = await generateKeyPair("RS256", { extractable: true });
  const state = {
    now: 1800000000000,
    enabled: true,
    revision: "1",
    fail: false,
    paused: false,
    defaultAgeMs: 600000,
    passkeys: "yes" as "yes" | "no" | "away",
    wires: [grant("caller", "alice", verify)],
  };
  const s = new Sessions(
    storage,
    {
      installation: "home",
      origin: "https://home.example.com",
      issuer: "https://team.example.com",
      adminAudience: "admin",
      passkeyAudience: "step",
      keys: async () => keys.publicKey,
      person: (email) => ({ member: email.split("@")[0]!, generation: "1" }),
      trustVersion: () => "1",
      // As `AccessPolicy`: possible until Cloudflare says no.
      passkeyPolicyPossible: () => state.passkeys !== "no",
      passkeyPolicyConfirmed: () => {
        if (state.passkeys === "away") throw new Refused({ reason: "provider-unreachable" });
        return state.passkeys === "yes";
      },
    },
    () => state.now,
  );
  const token = (person: string, aud = "admin", lifetime = 600) =>
    new SignJWT({ email: person + "@example.com" })
      .setProtectedHeader({ alg: "RS256" })
      .setAudience(aud)
      .setIssuer(s.auth.issuer)
      .setIssuedAt(state.now / 1000)
      .setExpirationTime(state.now / 1000 + (aud === "admin" ? 3600 : lifetime))
      .setJti(crypto.randomUUID())
      .sign(keys.privateKey);
  const publicKey = await exportJWK(keys.publicKey);
  const who = (leaf: string) => ({ memberId: M(leaf), plugin: null, preview: false });
  const operation: Operation = {
    target: "app",
    completion: "job",
    revision: "app-v1",
    spec: {
      op: call.op,
      text: "Read app",
      requirements: [{ ...app, level: "view", op: call.op }],
      ...classified([line.change("Read revision 1")], READS),
      pending: [],
      usedAt: null,
      answer: null,
      intent: null,
      requestedDuration: "once",
    },
  };
  const kernel: Kernel = {
    enabled: () => state.enabled,
    source: () => ({
      input: {
        ...world([], {
          members: [
            leaf("carol", "person"),
            leaf("alias", "token"),
            identity("pair", "bob", "alias"),
            set("both", "pair", "carol"),
          ],
        }),
        wires: state.wires,
      },
      settings: {
        defaultAgeMs: state.defaultAgeMs,
        methods: () => [
          { id: "access-passkey", assurance: "access-session", boundsConfirmed: true },
          { id: "browser-webauthn", assurance: "verified-time", actionBound: true },
        ],
      },
      providers: () => [
        {
          id: "build",
          leaf: M("ci"),
          issuer: "build.example",
          revision: state.revision,
          algorithm: "RS256",
          publicKey,
          predicate: check.predicate,
          subject: check.subject,
          maxLifetimeMs: 120000,
        },
      ],
    }),
    identity: ({ origin }) => who(origin.caller),
    operation: () => (state.paused ? null : operation),
    reserve: () => undefined,
    stage: (change) => {
      sql.exec("INSERT INTO outbox VALUES(?)", JSON.stringify(change));
      if (state.fail) throw Error("outbox interrupted");
    },
    commit: ({ id }) => {
      sql.exec("INSERT INTO dispatch VALUES(?)", id);
      return "committed";
    },
  };
  const api = (name: string, sessionRef?: string) => {
    const adapter = requestAdapter(s, kernel, {
      identity: who(name),
      login: sessionRef ? { sessionRef, device: "CLI" } : null,
    });
    /** A call, which runs as soon as everybody answered. */
    const start: typeof adapter.start = (...args) =>
      storage.transactionSync(() => {
        const result = adapter.start(...args);
        if (result.state !== "ready") return result;
        adapter.take(result.id);
        return { ...result, state: "consumed" };
      });
    return { ...adapter, start };
  };
  const login = async (name: string) => {
    const auth = await s.authenticate(await token(name));
    return { ...auth, ...api(name, auth.session.id) };
  };
  const alice = await login("alice");
  function response(client: ReturnType<typeof api>, id: string, action: RequestAction, label?: string) {
    const row = client
      .read(id)!
      .rows.find((r) => r.actions.includes(action) && (!label || r.label === label))!;
    return { requestId: id, rowId: row.id, nonce: row.nonce!, action };
  }
  const count = (table: string) => sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
  const start = (input = call) => {
    const result = alice.start(input);
    if (result.state !== "pending") throw Error(result.state);
    return result;
  };
  return { s, state, keys, kernel, operation, token, alice, login, api, start, response, count };
}
function test(name: string, run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  it(name, async () => {
    const stub = (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (_, state) => run(await fixture(state.storage)));
  });
}
test("a verified detached job waits for the exact origin and commits once after rollback", async ({
  state,
  alice,
  login,
  start,
  response,
  count,
  token,
}) => {
  state.enabled = false;
  expect(() => alice.start(call)).toThrow();
  state.enabled = true;
  const input = { ...call, command: { kind: "command", scope: "hmac", binding: "binding" } } as const;
  const { id } = start(input);
  const phone = await login("alice");
  const stranger = await login("bob");
  const action = response(phone, id, "verify");
  // Another login of the same person verifies without a code. Somebody else never can.
  expect(() => stranger.issueProof(action, "access")).toThrow();
  const { nonce } = phone.issueProof(action, "access");
  await phone.submitProof(action, nonce, { method: "access", token: await token("alice", "step") });
  expect(count("dispatch")).toBe(0);
  expect(phone.start(input).state).toBe("pending");
  expect(() => alice.start({ ...input, argsHash: "different" })).toThrow();
  state.fail = true;
  expect(() => alice.start(input)).toThrow("outbox interrupted");
  expect(count("dispatch")).toBe(0);
  state.fail = false;
  expect(alice.start(input).state).toBe("consumed");
  expect(phone.start(input)).toMatchObject({ state: "consumed", id });
  expect(count("dispatch")).toBe(1);
});
for (const then of ["yes", "no"] as const)
  test(`a verification waits while Cloudflare does not answer, and then it says ${then}`, async (f) => {
    const { state, alice, start, response, token, count } = f;
    const { id } = start();
    const action = response(alice, id, "verify");
    const { nonce } = alice.issueProof(action, "access");
    await alice.submitProof(action, nonce, { method: "access", token: await token("alice", "step") });
    state.passkeys = "away";
    expect(alice.read(id)!.state).toBe("ready");
    expect(refusal(() => alice.start(call))).toBe("provider-unreachable");
    expect(count("dispatch")).toBe(0);
    state.passkeys = then;
    expect(alice.read(id)!.state).toBe(then === "yes" ? "ready" : "stale");
    if (then === "yes") expect(alice.start(call)).toMatchObject({ id, state: "consumed" });
    expect(count("dispatch")).toBe(then === "yes" ? 1 : 0);
  });
test("overlapping sets reserve distinct principals and a failed automatic dispatch rolls back", async ({
  state,
  login,
  api,
  start,
  response,
  count,
}) => {
  state.wires = [grant("caller", "alice", approval("both"), approval("pair")), grant("direct", "both")];
  const { id } = start();
  const bob = await login("bob"),
    carol = await login("carol");
  expect(bob.read(id)!.rows.find((r) => r.label === "both")!.actions).toEqual(["deny"]);
  const first = response(bob, id, "approve", "pair");
  expect(bob.answer(first)).toBe(true);
  expect(refusal(() => bob.answer(first))).toBe("already-answered");
  expect(
    api("alias")
      .read(id)
      ?.rows.some((r) => r.actions.includes("approve")) ?? false,
  ).toBe(false);
  const last = response(carol, id, "approve");
  state.fail = true;
  expect(() => carol.answer(last)).toThrow("outbox interrupted");
  expect(count("request_answers")).toBe(1);
  state.fail = false;
  expect(carol.answer(last)).toBe(true);
  expect(count("dispatch")).toBe(1);
});
test("signed checks pin current trust and reserve JWT IDs through expiry", async ({
  s,
  state,
  keys,
  alice,
  api,
  start,
  response,
  count,
}) => {
  state.wires = [grant("caller", "alice", check, verify)];
  const ci = api("ci");
  async function sign(id: string) {
    const action = response(ci, id, "attest");
    const c = ci.signedChallenge(action, "build")!;
    const jwt = await new SignJWT({
      nonce: c.nonce,
      effect_digest: c.effectDigest,
      predicate: check.predicate,
      parameters: check.parameters,
    })
      .setProtectedHeader({ alg: "RS256" })
      .setAudience(c.audience)
      .setIssuer("build.example")
      .setSubject(check.subject)
      .setIssuedAt(s.now() / 1000)
      .setExpirationTime(s.now() / 1000 + 60)
      .setJti("unique")
      .sign(keys.privateKey);
    return ci.attest(action, "build", jwt);
  }
  const { id } = start();
  expect(alice.read(id)!.rows.every((r) => !r.nonce)).toBe(true);
  expect(await sign(id)).toBe(true);
  state.revision = "2";
  expect(alice.start(call)).toMatchObject({ id, state: "stale" });
  await expect(sign(start().id)).rejects.toThrow();
  expect(count("signed_check_receipts")).toBe(1);
  expect(count("dispatch")).toBe(0);
});
test("an unrelated Wire survives review while changed effects stale exact retry", async ({
  state,
  operation,
  alice,
  start,
}) => {
  const { id } = start();
  state.wires.push(wire("unrelated", onCard("doc"), "bob"));
  expect(start().id).toBe(id);
  operation.spec = { ...operation.spec, effects: ["Read revision 2"] };
  expect(alice.start(call)).toMatchObject({ id, state: "stale" });
});
test("answer step-up belongs to the answering login and cannot verify the caller, whose renewed login goes on", async ({
  s,
  state,
  start,
  login,
  token,
  alice,
  response,
  api,
  count,
}) => {
  state.wires = [grant("caller", "alice", approval("bob"), verify), grant("approver", "bob", verify)];
  const { id } = start();
  expect(start()).toMatchObject({ id });
  const bob = await login("bob");
  const action = response(bob, id, "approve");
  expect(refusal(() => bob.answer(action))).toBe("verify-first");
  const requirement = bob.answerRequirements(action)![0]!.id;
  const { nonce } = bob.issueProof(action, "access", requirement);
  await expect(
    bob.submitProof(action, nonce, { method: "access", token: await token("alice", "step") }, requirement),
  ).rejects.toThrow();
  await bob.submitProof(action, nonce, { method: "access", token: await token("bob", "step") }, requirement);
  const other = await login("bob");
  expect(refusal(() => other.answer(action))).toBe("verify-first");
  expect(bob.answer(action)).toBe(true);
  const caller = response(alice, id, "verify");
  const challenge = alice.issueProof(caller, "access");
  const next = await s.authenticate(await token("alice"), alice.handle!);
  const replacement = api("alice", next.session.id);
  expect(replacement.start(call)).toMatchObject({ state: "pending", id });
  expect(count("request_answers")).toBe(1);
  expect(response(replacement, id, "verify")).toEqual(caller);
  await replacement.submitProof(caller, challenge.nonce, {
    method: "access",
    token: await token("alice", "step"),
  });
  expect(replacement.start(call).state).toBe("consumed");
  expect(count("dispatch")).toBe(1);
});
test("an approval with a passkey counts after the login of its approver was renewed", async ({
  s,
  state,
  start,
  login,
  token,
  response,
}) => {
  state.wires = [
    grant("caller", "alice", approval("bob"), approval("carol")),
    grant("approver", "bob", verify),
    grant("other", "carol"),
  ];
  const { id } = start();
  const bob = await login("bob");
  const action = response(bob, id, "approve");
  const requirement = bob.answerRequirements(action)![0]!.id;
  const { nonce } = bob.issueProof(action, "access", requirement);
  await bob.submitProof(action, nonce, { method: "access", token: await token("bob", "step") }, requirement);
  expect(bob.answer(action)).toBe(true);
  await s.authenticate(await token("bob"), bob.handle!);
  expect(start()).toMatchObject({ id, state: "pending" });
});
test("one-use WebAuthn proof rolls back with the intent, then disappears at commit", async ({
  s,
  kernel,
  state,
  alice,
  token,
  start,
  response,
  count,
}) => {
  state.wires = [
    grant("caller", "alice", { kind: "verification", maxAgeMs: 0, methods: ["browser-webauthn"] }),
  ];
  const attempt = {
    session: alice.session.id,
    attempt: "enroll",
    scope: "alice",
    deadline: s.now() + 120000,
  };
  const { nonce } = issue(s, attempt, "register-browser");
  kernel.browser = {
    register: async () => ({ credentialId: "browser", material: "key", counter: 0 }),
    assert: async (expected, _, reply) => {
      expect(reply).toBe(expected.challenge);
      return 1;
    },
  };
  const keyId = await enrollBrowser(
    s,
    { attempt, nonce, passkeyToken: await token("alice", "step"), accept: () => true },
    kernel.browser,
    null,
  );
  const { id } = start();
  const action = response(alice, id, "verify");
  expect(() => alice.issueProof(action, "access")).toThrow();
  const challenge = alice.issueProof(action, { keyId });
  await alice.submitProof(action, challenge.nonce, { method: "browser", keyId, response: challenge.nonce });
  expect(count("verification_proofs")).toBe(1);
  state.fail = true;
  expect(() => alice.start(call)).toThrow();
  expect(count("verification_proofs")).toBe(1);
  state.fail = false;
  expect(alice.start(call).state).toBe("consumed");
  expect(count("verification_proofs")).toBe(0);
  expect(start().id).not.toBe(id);
});
test("inherited age, Pause and changes to the selected Wire stale outstanding actions", async ({
  state,
  alice,
  start,
}) => {
  const first = start();
  state.defaultAgeMs = 720000;
  expect(alice.start(call)).toMatchObject({ id: first.id, state: "stale" });
  const next = start();
  state.paused = true;
  expect(alice.start(call)).toMatchObject({ id: next.id, state: "stale" });
  state.paused = false;
  const last = start();
  state.wires = [grant("caller", "alice")];
  expect(alice.start(call)).toMatchObject({ id: last.id, state: "stale" });
  expect(alice.start(call).state).toBe("direct");
});
test("whoever did not sign in makes no request", async ({ state, operation, api, count }) => {
  state.wires = [grant("public", "everyone", approval("bob")), grant("bob", "bob")];
  operation.completion = "retry";
  expect(() => api("everyone").start(call)).toThrow();
  expect(count("request_parents")).toBe(0);
});
test("equivalent requests reuse two distinct row proofs until their signed expiry", async ({
  state,
  alice,
  token,
  start,
  response,
  count,
}) => {
  state.wires = [grant("caller", "alice", verify, { ...verify, maxAgeMs: 720000 })];
  const { id } = start();
  const step = await token("alice", "step");
  for (let i = 0; i < 2; i++) {
    const action = response(alice, id, "verify");
    const { nonce } = alice.issueProof(action, "access");
    await alice.submitProof(action, nonce, { method: "access", token: step });
  }
  expect(count("verification_proofs")).toBe(2);
  expect(alice.start(call).state).toBe("consumed");
  expect(alice.start(call).state).toBe("consumed");
  expect(count("dispatch")).toBe(2);
  state.now += 600000;
  expect(start().id).not.toBe(id);
  expect(count("dispatch")).toBe(2);
});
test("the inbox and notification outbox follow the remaining eligible assignments", async ({
  s,
  state,
  start,
  login,
  response,
  count,
}) => {
  state.wires = [grant("caller", "alice", approval("both"), approval("team")), grant("direct", "both")];
  const { id } = start();
  const outbox = () =>
    s.sql.exec<{ message: string }>("SELECT message FROM outbox ORDER BY rowid DESC LIMIT 1").one().message;
  const bob = await login("bob");
  const carol = await login("carol");
  const first = response(bob, id, "approve", "team");
  const other = response(carol, id, "approve", "both");
  expect(JSON.parse(outbox()).prompts).toEqual(
    expect.arrayContaining([
      { rowId: first.rowId, nonce: first.nonce, leaves: ["bob"] },
      { rowId: other.rowId, nonce: other.nonce, leaves: ["alias", "bob", "carol"] },
    ]),
  );
  expect(outbox()).not.toContain(bob.session.id);
  expect(bob.answer(first)).toBe(true);
  expect(JSON.parse(outbox()).dismiss).toEqual([first.rowId]);
  state.wires = [grant("caller", "alice", approval("both"), approval("team")), grant("direct", "carol")];
  expect(refusal(() => carol.answer(other))).toBe("request-gone");
  expect(count("dispatch")).toBe(0);
  expect(JSON.parse(outbox()).dismiss).toHaveLength(2);
});
test("an independent sibling denial requires its own proof and cannot reserve a second approval", async ({
  state,
  start,
  login,
  response,
  token,
  count,
  alice,
}) => {
  state.wires = [
    grant("caller", "alice", approval("both"), approval("pair")),
    grant("direct", "both", verify),
  ];
  const { id } = start();
  const bob = await login("bob");
  const approve = response(bob, id, "approve", "pair");
  async function prove(action: typeof approve) {
    const requirement = bob.answerRequirements(action)![0]!.id;
    const { nonce } = bob.issueProof(action, "access", requirement);
    await bob.submitProof(
      action,
      nonce,
      { method: "access", token: await token("bob", "step") },
      requirement,
    );
  }
  await prove(approve);
  expect(bob.answer(approve)).toBe(true);
  const deny = response(bob, id, "deny", "both");
  expect(refusal(() => bob.answer({ ...deny, action: "approve" }))).toBe("not-an-approver");
  expect(refusal(() => alice.answer(deny))).toBe("not-an-approver");
  expect(refusal(() => bob.answer(deny))).toBe("verify-first");
  await prove(deny);
  expect(bob.answer(deny)).toBe(true);
  expect(refusal(() => bob.answer(deny))).toBe("request-closed");
  expect(alice.read(id)?.state).toBe("denied");
  expect(count("dispatch")).toBe(0);
});

test("a revoked longer answer proof cannot shadow a valid shorter replacement", async ({
  s,
  state,
  start,
  login,
  response,
  token,
  count,
}) => {
  state.wires = [grant("caller", "alice", approval("bob")), grant("direct", "bob", verify)];
  const { id } = start();
  const bob = await login("bob");
  const action = response(bob, id, "approve");
  async function prove(jwt: string) {
    const requirement = bob.answerRequirements(action)![0]!.id;
    const { nonce } = bob.issueProof(action, "access", requirement);
    await bob.submitProof(action, nonce, { method: "access", token: jwt }, requirement);
  }
  const first = await token("bob", "step");
  await prove(first);
  await s.signOut(first, "passkey");
  expect(refusal(() => bob.answer(action))).toBe("verify-first");
  await prove(await token("bob", "step", 120));
  expect(bob.answer(action)).toBe(true);
  expect(count("dispatch")).toBe(1);
});

test("a signed check that finds a paused request closes it for good", async ({
  s,
  state,
  keys,
  alice,
  api,
  start,
  response,
}) => {
  state.wires = [grant("caller", "alice", check, verify)];
  const ci = api("ci");
  const { id } = start();
  const action = response(ci, id, "attest");
  const { nonce, effectDigest, audience } = ci.signedChallenge(action, "build")!;
  const { predicate, parameters } = check;
  const jwt = await new SignJWT({ nonce, effect_digest: effectDigest, predicate, parameters })
    .setProtectedHeader({ alg: "RS256" })
    .setAudience(audience)
    .setIssuer("build.example")
    .setSubject(check.subject)
    .setIssuedAt(s.now() / 1000)
    .setExpirationTime(s.now() / 1000 + 60)
    .setJti("late")
    .sign(keys.privateKey);
  const sent = ci.attest(action, "build", jwt);
  // The first look is over. The Pause comes while the signature is checked.
  state.paused = true;
  await expect(sent).rejects.toThrow();
  state.paused = false;
  expect(alice.read(id)!.state).toBe("stale");
});
