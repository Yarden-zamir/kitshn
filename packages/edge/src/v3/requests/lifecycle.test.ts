import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RECEIPT_TTL } from "@kitshn/core/client";
import { expect, it, onTestFinished } from "vitest";
import { REQUEST_SCHEMA } from "../db/request-schema.ts";
import type { Actor, Change, FrozenAsk, Origin, RequestAuthority, Requirement, Review } from "./authority.ts";
import type { RequestAction, RequestResponse } from "@kitshn/core/client";
import { Requests } from "./lifecycle.ts";

const actor = (leaf: string, principal = leaf): Actor => ({ leaf, principal });
const caller = actor("person");
const approver = actor("owner");
const login = { sessionRef: "private-session", device: "Desktop" };
const replacement = { sessionRef: "next", device: "CLI" };
const origin: Origin = {
  installation: "home",
  caller: "person",
  principal: "person",
  identity: "verifier-digest",
  argsHash: "keyed-input",
  reference: { kind: "exact", binding: "context" },
};
const command: Origin = {
  ...origin,
  reference: { kind: "command", scope: "command-digest", binding: "input-digest" },
};
const ask: FrozenAsk = {
  id: "ask",
  op: "deploy",
  target: "app",
  origin,
  text: "Deploy app",
  effects: ["Replace worker"],
  scopeDigest: "review",
  paths: ["wire"],
  expiresAt: 100,
  completion: "retry",
};
const approval: Requirement = { id: "a", kind: "approval", label: "Owner" };
const verification: Requirement = { id: "v", kind: "verification", label: "Verify now" };
const signed: Requirement = { id: "s", kind: "signed-check", label: "CI" };
const proof = { evidenceRef: "proof-ref", validUntil: 99 };

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "request-test-"));
  const path = join(dir, "db");
  let db = new DatabaseSync(path);
  onTestFinished(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const statement of REQUEST_SCHEMA) db.exec(statement);
  db.exec(`CREATE TABLE effects(id TEXT PRIMARY KEY);
    CREATE TABLE notifications(change TEXT);
    CREATE TABLE invalidations(id TEXT);
    CREATE TABLE command_receipts(scope TEXT PRIMARY KEY,id TEXT,op TEXT,binding TEXT);`);
  const storage = {
    sql: {
      exec(text: string, ...args: (string | number | null)[]) {
        const statement = db.prepare(text);
        const results = statement.all(...args);
        return {
          toArray: () => results,
          one: () => {
            expect(results).toHaveLength(1);
            return results[0];
          },
          rowsWritten: db.prepare("SELECT changes() AS n").get()!.n,
        };
      },
    },
    transactionSync<T>(body: () => T) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const value = body();
        db.exec("COMMIT");
        return value;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as Pick<DurableObjectStorage, "sql" | "transactionSync">;
  const revoked = new Set<string>();
  const authority: RequestAuthority = {
    current: (r) => r.scopeDigest === (r.started ? "started" : "review"),
    digest: (r) => (r.started ? "started" : "review"),
    part: () => null,
    origin: () => true,
    session: (_, ref) => (revoked.has(ref) ? "ended" : "live"),
    valid: (_, __, answer) => answer.evidenceRef === "proof-ref",
    feasible: () => true,
    asked: (review, who) => who.leaf === review.origin.caller,
    visible: (_, who) => who.leaf !== "stranger",
    eligible: (_, __, who) => who.leaf !== "restricted",
    invalidate: (_, attempt) => {
      db.prepare("INSERT INTO invalidations VALUES(?)").run(attempt.attemptId);
    },
    commit: (r) => {
      db.prepare("INSERT INTO effects VALUES(?)").run(r.id);
      return "committed";
    },
    stage: (change) => {
      db.prepare("INSERT INTO notifications VALUES(?)").run(JSON.stringify(change));
    },
  };
  const requests = new Requests(storage, authority);
  const view = (who = caller, now = 1) => requests.read("ask", who, now)!;
  const response = (id = "a", action: RequestAction = "approve", who = approver): RequestResponse => ({
    requestId: "ask",
    rowId: id,
    action,
    nonce: view(who).rows.find((row) => row.id === id)!.nonce!,
  });
  const changes = () => Number(db.prepare("SELECT total_changes() AS n").get()!.n);
  return {
    requests,
    authority,
    revoked,
    view,
    response,
    changes,
    restart() {
      db.close();
      db = new DatabaseSync(path);
      return new Requests(storage, authority);
    },
    exec: (sql: string) => db.exec(sql),
    count: (table: string) => db.prepare("SELECT count(*) AS n FROM " + table).get()!.n,
    events: () =>
      db
        .prepare("SELECT change FROM notifications")
        .all()
        .map((row) => JSON.parse(String(row.change)) as Change),
  };
}

/** The same call again, which runs as soon as everybody answered. */
function resend(
  requests: Requests,
  ...[origin, login, now]: [Origin, Parameters<Requests["retry"]>[2], number]
) {
  const { state } = requests.retry("ask", origin, login, now);
  if (state === "ready") requests.take("ask", now);
  return { state: state === "ready" ? "consumed" : state };
}

it("reserves only feasible distinct principals, rejects a late denial and dismisses every closed row", () => {
  const f = fixture();
  f.authority.feasible = (r) => r.rows.find((row) => row.id === "a")?.answer?.principal !== "only-b";
  f.requests.create(ask, [approval, { ...approval, id: "b" }], null, 0);
  const first = f.response();
  expect(f.requests.answer(first, actor("only-b"), proof, 2)).toEqual({ reason: "not-an-approver" });
  expect(f.requests.answer(first, actor("restricted"), proof, 2)).toEqual({ reason: "not-an-approver" });
  expect(f.requests.answer({ ...first, action: "deny" }, caller, proof, 2)).toEqual({
    reason: "not-an-approver",
  });
  expect(f.requests.answer(first, approver, proof, 2)).toBe(true);
  expect(f.requests.answer({ ...first, action: "deny" }, actor("other"), proof, 2)).toEqual({
    reason: "already-answered",
  });
  expect(f.requests.answer(f.response("b"), actor("alias", "owner"), proof, 2)).toEqual({
    reason: "not-an-approver",
  });
  expect(f.requests.answer(f.response("b", "deny", actor("other")), actor("other"), proof, 2)).toBe(true);
  expect(resend(f.restart(), origin, null, 3)).toEqual({ state: "denied" });
  expect(f.events().at(-1)).toEqual({ requestId: "ask", dismiss: ["a", "b"], prompt: [] });
  expect(f.count("effects")).toBe(0);
});

it("lets an eligible principal deny another row after approving a sibling", () => {
  const f = fixture();
  f.requests.create(ask, [approval, { ...approval, id: "b" }], null, 0);
  expect(f.requests.answer(f.response(), approver, proof, 1)).toBe(true);
  expect(f.requests.answer(f.response("b", "deny"), approver, proof, 2)).toBe(true);
  expect(resend(f.restart(), origin, null, 3)).toEqual({ state: "denied" });
  expect(f.count("effects")).toBe(0);
});

it("finishes checks before verification, rotates the nonce once, retains approvals and never extends the deadline", () => {
  const f = fixture();
  f.requests.create(ask, [approval, verification, signed], login, 0);
  expect(f.view(actor("stranger"))).toBeNull();
  expect(f.view().rows.find((row) => row.id === "v")!.actions).toEqual([]);
  expect(f.requests.answer(f.response(), approver, proof, 1)).toBe(true);
  expect(f.requests.answer(f.response("s", "attest"), actor("ci"), proof, 1)).toBe(true);
  expect(f.events().at(-1)?.prompt).toEqual(["v"]);
  const verify = f.response("v", "verify", caller);
  const issue = (review: Review) => review.attempt?.attemptId;
  const old = f.requests.inspect(verify, caller, 2, issue);
  expect(old).toBeTruthy();
  expect(f.requests.inspect(verify, actor("alias", "person"), 2, issue)).toEqual({
    refusal: { reason: "not-an-approver" },
  });
  expect(f.requests.answer(verify, caller, proof, 2)).toBe(true);
  expect(resend(f.requests, origin, replacement, 3)).toEqual({ state: "pending" });
  expect(f.count("effects")).toBe(0);
  f.revoked.add(login.sessionRef);
  const writes = f.changes();
  resend(f.requests, origin, replacement, 4);
  expect(f.changes() - writes).toBe(7);
  resend(f.requests, origin, { sessionRef: "loser", device: "Other" }, 4);
  expect(f.count("invalidations")).toBe(1);
  const next = f.response("v", "verify", caller);
  expect(next.nonce).not.toEqual(verify.nonce);
  expect(f.requests.inspect(next, caller, 5, issue)).not.toBe(old);
  expect(f.requests.answer(verify, caller, proof, 5)).toEqual({ reason: "request-changed" });
  expect(f.view(caller, 5)).toMatchObject({ expiresAt: 100, originDevice: "CLI", state: "pending" });
  expect(f.count("request_answers")).toBe(2);
  expect(f.requests.answer(next, caller, proof, 6)).toBe(true);
  expect(resend(f.restart(), origin, replacement, 7)).toMatchObject({ state: "consumed" });
  expect(f.count("effects")).toBe(1);
  expect(JSON.stringify([f.events(), f.view(caller, 8)])).not.toMatch(
    /session|proof-ref|keyed-input|verifier-digest/,
  );
});

it("requires the reserved command and rejects mutations to every binding, even after consumption", () => {
  const f = fixture();
  const create = () => f.requests.create({ ...ask, origin: command }, [approval], null, 0);
  expect(create).toThrow();
  f.exec("INSERT INTO command_receipts VALUES('ask:command-digest','ask','deploy','input-digest')");
  create();
  f.requests.answer(f.response(), approver, proof, 1);
  const mismatches: Origin[] = [
    origin,
    { ...command, caller: "alias" },
    { ...command, identity: "new verifier" },
    { ...command, installation: "other" },
    { ...command, argsHash: "other" },
    { ...command, reference: { kind: "command", scope: "other", binding: "input-digest" } },
    { ...command, reference: { kind: "command", scope: "command-digest", binding: "other" } },
  ];
  for (const pass of [1, 2]) {
    for (const wrong of mismatches) expect(() => resend(f.requests, wrong, null, pass)).toThrow();
    expect(resend(f.requests, command, null, pass)).toMatchObject({ state: "consumed" });
  }
  expect(f.count("effects")).toBe(1);
});

it.each(["person", "token", "repo", "machine", "attested"])(
  "resumes exact %s retries without a login handle",
  (leaf) => {
    const f = fixture();
    const source: Origin = {
      ...origin,
      caller: leaf,
      reference: { kind: "exact", binding: "origin" },
    };
    f.requests.create({ ...ask, origin: source }, [approval], null, 0);
    f.requests.answer(f.response(), approver, proof, 1);
    expect(() =>
      resend(
        f.requests,
        { ...source, reference: { ...source.reference, binding: "another workflow" } },
        null,
        2,
      ),
    ).toThrow();
    expect(resend(f.restart(), source, null, 2)).toMatchObject({ state: "consumed" });
  },
);

it.each(["job", "client", "oauth"] as const)(
  "only the originating session can commit verified %s after rollover",
  (completion) => {
    const f = fixture();
    f.requests.create({ ...ask, completion }, [verification], login, 0);
    const first = f.response("v", "verify", caller);
    f.revoked.add(login.sessionRef);
    expect(f.requests.answer(first, caller, proof, 1)).toEqual({ reason: "request-changed" });
    expect(f.count("effects")).toBe(0);
    resend(f.requests, origin, replacement, 2);
    const response = f.response("v", "verify", caller);
    expect(f.requests.answer(response, caller, proof, 3)).toBe(true);
    expect(f.restart().answer(response, caller, proof, 4)).toEqual({ reason: "already-answered" });
    expect(resend(f.requests, origin, null, 4)).toEqual({ state: "pending" });
    expect(resend(f.requests, origin, { sessionRef: "other", device: "Phone" }, 4)).toEqual({
      state: "pending",
    });
    expect(f.count("effects")).toBe(0);
    expect(resend(f.requests, origin, replacement, 5)).toMatchObject({ state: "consumed" });
    expect(f.count("effects")).toBe(1);
    expect(resend(f.requests, origin, null, 5)).toEqual({ state: "consumed" });
  },
);

it("rolls back work and receipt together and recovers an observed effect after losing the reply", () => {
  const f = fixture();
  f.requests.create(ask, [approval], null, 0);
  f.requests.answer(f.response(), approver, proof, 1);
  const stage = f.authority.stage;
  f.authority.stage = () => {
    throw Error("interrupted");
  };
  expect(() => resend(f.requests, origin, null, 2)).toThrow("interrupted");
  expect(f.count("effects")).toBe(0);
  expect(f.count("request_receipts")).toBe(0);
  f.authority.stage = stage;
  resend(f.restart(), origin, null, 3);
  expect(f.requests.confirm("ask")).toBe(true);
  expect(f.requests.confirm("ask")).toBe(false);
  expect(resend(f.restart(), origin, replacement, 101)).toEqual({ state: "consumed" });
  expect(f.count("effects")).toBe(1);
  f.requests.sweep(3 + RECEIPT_TTL);
  for (const table of ["request_parents", "request_rows", "request_answers", "request_receipts"])
    expect(f.count(table)).toBe(0);
});

it("renews an expired proof inside the original session and expires lazily without polling writes", () => {
  const f = fixture();
  f.requests.create(ask, [verification], login, 0);
  const first = f.response("v", "verify", caller);
  f.requests.answer(first, caller, { ...proof, validUntil: 5 }, 1);
  expect(resend(f.requests, origin, login, 5)).toEqual({ state: "pending" });
  expect(f.requests.answer(first, caller, proof, 6)).toEqual({ reason: "request-changed" });
  const before = f.changes();
  expect(f.requests.nextDue()).toBe(100);
  expect(f.view(caller, 99).state).toBe("pending");
  expect(f.changes()).toBe(before);
  expect(f.view(caller, 100).state).toBe("expired");
  expect(f.changes() - before).toBe(3);
  expect(resend(f.requests, origin, replacement, 101)).toEqual({ state: "expired" });
});

it.each(["current", "valid", "origin", "feasible"] as const)("stales on revoked %s at use", (field) => {
  const f = fixture();
  f.requests.create(ask, [approval], null, 0);
  f.requests.answer(f.response(), approver, proof, 1);
  f.authority[field] = () => false;
  expect(resend(f.requests, origin, null, 2)).toEqual({ state: "stale" });
  expect(f.count("effects")).toBe(0);
});

it("bounds open requests, takes one back only for who asked and sweeps a bounded batch", () => {
  const f = fixture();
  for (let i = 0; i < 32; i++)
    f.requests.create(
      { ...ask, id: String(i), origin: i === 0 ? origin : { ...origin, argsHash: String(i) } },
      [approval],
      null,
      0,
    );
  const more = { ...ask, id: "32", origin: { ...origin, argsHash: "32" } };
  expect(() => f.requests.create(more, [approval], null, 0)).toThrow();
  const no = (mine: boolean) => (mine ? null : ({ reason: "not-yours-to-take-back" } as const));
  expect(f.requests.takeBack("0", { leaf: "other", principal: "other" }, 2, no)).toMatchObject({
    reason: expect.stringMatching(/request-gone|not-yours/),
  });
  expect(f.requests.takeBack("none", caller, 2, no)).toEqual({ reason: "request-gone" });
  expect(f.requests.takeBack("0", caller, 2, no)).toBe(true);
  expect(f.requests.takeBack("0", caller, 3, no)).toEqual({ reason: "request-closed", state: "cancelled" });
  f.requests.create(ask, [approval], null, 4);
  f.requests.sweep(100);
  expect(f.requests.nextDue()).toBe(2 + RECEIPT_TTL);
  expect(f.view(caller, 101).state).toBe("expired");
});

it("ends each request in time, also beside one that cannot be read", () => {
  const f = fixture();
  for (const id of ["bad", "good"])
    f.requests.create({ ...ask, id, origin: { ...origin, argsHash: id } }, [approval], null, 0);
  f.exec("DELETE FROM request_rows WHERE parent='bad'");
  f.requests.sweep(100);
  expect(f.count("request_parents WHERE closed='expired'")).toBe(2);
  // Both go with the next clean-up, so no alarm comes again and again for one of them.
  expect(f.requests.nextDue()).toBe(100 + RECEIPT_TTL);
});

it("rejects an alias denying its own request and never consumes a partially restored review", () => {
  const f = fixture();
  f.requests.create(ask, [approval, verification], login, 0);
  expect(f.requests.answer(f.response("a", "deny"), actor("alias", "person"), proof, 1)).toEqual({
    reason: "not-an-approver",
  });
  f.requests.answer(f.response(), approver, proof, 1);
  f.exec("DELETE FROM request_rows WHERE id='v'");
  expect(() => resend(f.restart(), origin, login, 2)).toThrow("Request unavailable");
  expect(f.count("effects")).toBe(0);
});

it("will not rebind a command after its reservation changes", () => {
  const f = fixture();
  f.exec("INSERT INTO command_receipts VALUES('ask:command-digest','ask','deploy','input-digest')");
  f.requests.create({ ...ask, origin: command }, [verification], login, 0);
  f.revoked.add(login.sessionRef);
  f.exec("UPDATE command_receipts SET id='another'");
  expect(resend(f.requests, command, replacement, 2)).toEqual({ state: "stale" });
  expect(f.count("invalidations")).toBe(1);
  expect(f.count("effects")).toBe(0);
});

it("rolls back the final answer and detached intent if staging dismissal fails", () => {
  const f = fixture();
  f.requests.create({ ...ask, completion: "job" }, [approval], null, 0);
  const response = f.response();
  const stage = f.authority.stage;
  f.authority.stage = () => {
    throw Error("interruption");
  };
  expect(() => f.requests.answer(response, approver, proof, 1)).toThrow("interruption");
  expect(f.count("effects")).toBe(0);
  expect(f.count("request_answers")).toBe(0);
  f.authority.stage = stage;
  expect(f.restart().answer(response, approver, proof, 2)).toBe(true);
  expect(f.count("effects")).toBe(1);
});

it("finds only the exact open resend without a client ID, never a completed call with the same input", () => {
  const f = fixture();
  f.requests.create(ask, [approval], null, 0);
  expect(() => f.requests.create({ ...ask, id: "other" }, [approval], null, 0)).toThrow();
  expect(f.requests.pending("deploy", { ...origin, identity: "another verifier" }, 2)).toBeNull();
  expect(f.requests.pending("other", origin, 2)).toBeNull();
  expect(f.requests.pending("deploy", origin, 2)?.id).toBe("ask");
  f.requests.answer(f.response(), approver, proof, 1);
  expect(f.restart().pending("deploy", origin, 2)?.id).toBe("ask");
  resend(f.requests, origin, null, 2);
  expect(f.requests.pending("deploy", origin, 2)).toBeNull();
});

it("makes room for the same call once its time is over", () => {
  const f = fixture();
  f.requests.create(ask, [approval], null, 0);
  expect(f.requests.pending("deploy", origin, ask.expiresAt - 1)?.id).toBe("ask");
  expect(f.requests.pending("deploy", origin, ask.expiresAt)).toBeNull();
  const next = { ...ask, id: "next", expiresAt: ask.expiresAt + 1 };
  f.requests.create(next, [approval], null, ask.expiresAt);
  expect(f.requests.pending("deploy", origin, ask.expiresAt)?.id).toBe("next");
});
