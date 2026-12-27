import {
  KERNEL_SETS,
  KITSHN_ROOM_ID,
  mapOperations,
  type MemberId,
  type RequestAction,
  type SubscriptionSpec,
  type WireRequirement,
} from "@kitshn/core";
import { allOf, type RunsOn } from "../src/v3/kernel/passes.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, generateKeyPair } from "jose";
import { expect, it, vi } from "vitest";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { IDENTITY_SWITCH_KEY } from "../src/v3/db/identity-migration.ts";
import * as store from "../src/v3/db/store.ts";
import { changeIdentity, identitySnapshot } from "../src/v3/db/identity-store.ts";
import { Sessions } from "../src/v3/identity/session.ts";
import { askNames } from "../src/v3/kernel/ask-names.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { EventEngine } from "../src/v3/kernel/pubsub.ts";
import {
  NO_ASK_HINT,
  renderCardText,
  runOp,
  type Caller,
  type PluginRun,
  type OpOutcome,
} from "../src/v3/kernel/op.ts";
import {
  deployRequests,
  operationKernel,
  type OperationRequest,
} from "../src/v3/kernel/operation-requests.ts";

import { createRegistry } from "../src/v3/plugins/registry.ts";
import { samples } from "../../core/src/op-samples.ts";
import {
  execOps,
  type JobId,
  type CardId,
  newSessionKey,
  jwkThumbprint,
  exportSessionJwk,
  proveSession,
  type SessionGrant,
} from "@kitshn/core";
import { card } from "../src/v3/db/testkit.ts";
import {
  activeServiceAction,
  UnconfirmedJobRequest,
  type ExecRuntime,
  endJob,
  startedJob,
} from "../src/v3/kernel/exec.ts";
import { gatePasses, redeemPass, revokedJobs, prunePasses } from "../src/v3/kernel/passes.ts";
import { currentProjection } from "../src/v3/kernel/external-projection.ts";
import { commandPage } from "../src/v3/kernel/command-page.ts";
import { requestCommand } from "../src/v3/kernel/operation-requests.ts";
import { trackSql } from "../src/v3/db/cost.ts";
import { requestAdapter } from "../src/v3/requests/adapter.ts";
import type { V3Env } from "../src/v3/worker.ts";

const member = (id: string) => id as MemberId;
const approval = { kind: "approval", memberId: member("reviewers"), self: true } as const;
const verification = { kind: "verification", methods: ["access-passkey"], maxAgeMs: null } as const;
const input = { roomId: "garden", name: "Orchard" };
const now = 1800000000000;

async function setup(storage: DurableObjectStorage) {
  const { sql } = storage;
  migrateV3(storage, "activate-identity");

  sql.exec("CREATE TABLE prompts(body TEXT)");
  for (const id of ["owner", "sam", "svc", "repo"])
    store.putMember(sql, {
      id,
      kind: "leaf",
      verifier: id === "svc" ? "token" : id === "repo" ? "repo" : "person",
      externalId: id + "@example.com",
      body: id === "repo" ? { repoId: "123" } : {},
    });
  store.putMember(sql, { kind: "set", id: "reviewers", body: {} });
  store.putMember(sql, { kind: "set", id: "leavers", body: { name: "Leavers" } });
  store.addMemberEdge(sql, "reviewers", "owner");
  store.putRoom(sql, { id: "garden", name: "Garden", parentRoomId: null });
  store.putCard(sql, {
    id: "apple",
    name: "Apple",
    roomId: "garden",
    placeId: null,
    icon: null,
    notes: "",
    links: [],
    tags: [],
    capabilities: {},
  });
  const grant = {
    targetKind: "room",
    targetId: "garden",
    level: "control",
    ops: null,
    endsAt: null,
  } as const;
  store.putWire(sql, {
    ...grant,
    id: "admin",
    who: "owner",
    targetId: KITSHN_ROOM_ID,
    asks: null,
    needsPasskey: false,
  });
  const allow = (who: string, ...requirements: WireRequirement[]) =>
    changeIdentity(
      storage,
      { revision: identitySnapshot(sql).revision, wires: [{ ...grant, id: "grant", who, requirements }] },
      { extendedWrites: true, supported: () => true, authorize: () => true },
    );
  const keys = await generateKeyPair("RS256");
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
      passkeyPolicyConfirmed: () => true,
    },
    () => now,
  );
  const token = (aud: string) =>
    new SignJWT({ email: "sam@example.com" })
      .setProtectedHeader({ alg: "RS256" })
      .setAudience(aud)
      .setIssuer(s.auth.issuer)
      .setIssuedAt(now / 1000)
      .setExpirationTime(now / 1000 + 600)
      .setJti(crypto.randomUUID())
      .sign(keys.privateKey);
  const login = async () => ({
    sessionRef: (await s.authenticate(await token("admin"))).session.id,
    device: "CLI",
  });
  const state = { fail: false, enabled: true };
  const hooks: OperationRequest = {
    sessions: s,
    enabled: () => state.enabled,
    login: null,
    stage: (change) => {
      sql.exec("INSERT INTO prompts VALUES(?)", JSON.stringify(change));
      if (state.fail) throw Error("outbox interrupted");
      return undefined;
    },
  };
  const caller = (id: string): Caller => ({
    memberId: member(id),
    plugin: null,
    preview: false,
    ask: NO_ASK_HINT,
    passkey: false,
    ...(id === "repo" ? { oidcRepoId: "123", oidcRunId: "1" } : {}),
  });
  const plugins: PluginRun = {
    requestId: "first",
    askKey: new Uint8Array(32),
    registry: createRegistry([]),
    body: null,
    publish: () => {},
    identityRequest: hooks,
  };
  const run = async (
    id: string,
    options: Partial<PluginRun> = {},
    person: Partial<Caller> = {},
    op = "room.rename",
    args: unknown = input,
  ) => (await runOp(storage, { ...caller(id), ...person }, op, args, now, { ...plugins, ...options })).result;
  function action(
    name: string,
    id: string,
    action: RequestAction,
    session: OperationRequest["login"] = null,
  ) {
    const api = requestAdapter(s, operationKernel(hooks), { identity: caller(name), login: session });
    const row = api.read(id)!.rows.find((r) => r.actions.includes(action))!;
    return { api, response: { requestId: id, rowId: row.id, nonce: row.nonce!, action } };
  }
  const approve = (id: string) => {
    const { api, response } = action("owner", id, "approve");
    return api.answer(response);
  };
  const room = () => store.getRoom(sql, "garden")!.name;
  const count = (table: string) => sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
  /** The rows that one answer reads, against one reading of everything that decides about access. */
  const answerCost = (id: string) => {
    const measured = (work: (sessions: Sessions) => unknown) => {
      // Another change of the map, so nothing that an earlier step read still counts.
      store.putRoom(sql, { id: "other", name: crypto.randomUUID(), parentRoomId: null });
      const tracked = trackSql(sql);
      const counted = {
        sql: tracked.sql,
        transactionSync: <T>(run: () => T) => storage.transactionSync(run),
      };
      work(new Sessions(counted, s.auth, s.now));
      return tracked.cost().rowsRead;
    };
    const { response } = action("owner", id, "approve");
    const once = measured((sessions) => operationKernel({ ...hooks, sessions }).source());
    const auth = { identity: caller("owner"), login: null };
    const rows = measured((sessions) => {
      const api = requestAdapter(sessions, operationKernel({ ...hooks, sessions }), auth);
      expect(api.answer(response)).toBe(true);
    });
    return { once, rows };
  };
  return {
    answerCost,
    sql,
    storage,
    hooks,
    allow,
    login,
    token,
    run,
    action,
    approve,
    room,
    count,
    state,
    grant,
  };
}
function test(name: string, body: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  it(name, async () => {
    const stub = (env as unknown as V3Env).KITSHN.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (_, state) => body(await setup(state.storage)));
  });
}
function pending(result: OpOutcome["result"]) {
  if (!("askId" in result)) throw Error(JSON.stringify(result));
  return result.askId;
}

test("real approval and signed verification wait for origin retry and atomically record one change", async ({
  hooks,
  allow,
  login,
  token,
  run,
  action,
  approve,
  room,
  count,
  state,
  sql,
}) => {
  allow("sam", approval, verification);
  const origin = await login();
  const options = { identityRequest: { ...hooks, login: origin } };
  const first = await run("sam", options);
  expect(first).toMatchObject({ identityRequest: true });
  const id = pending(first);
  expect(count("asks")).toBe(0);
  expect(count("request_operation_refs")).toBe(1);
  approve(id);
  const { api, response } = action("sam", id, "verify", origin);
  const { nonce } = api.issueProof(response, "access");
  await api.submitProof(response, nonce, { method: "access", token: await token("step") });
  expect(room()).toBe("Garden");
  expect(pending(await run("sam", { identityRequest: { ...hooks, login: await login() } }))).toBe(id);
  expect(await run("sam", options, {}, "room.rename", { ...input, name: "Changed" })).toMatchObject({
    error: { code: "invalid" },
  });
  state.fail = true;
  expect(await run("sam", options)).toMatchObject({ ok: false });
  expect(room()).toBe("Garden");
  expect(count("request_receipts")).toBe(0);
  state.fail = false;
  const done = await run("sam", options);
  expect(done).toMatchObject({ ok: true, data: { changeId: expect.any(String) } });
  expect(room()).toBe("Orchard");
  // Its request ID answers with the same result, and writes nothing.
  expect(await run("sam", options)).toEqual(done);
  expect(await run("sam", options, {}, "command.status", { requestId: "first" })).toMatchObject({
    ok: true,
    data: { outcome: "confirmed", result: (done as { data: unknown }).data },
  });
  expect(count("changes")).toBe(1);
  expect(count("request_receipts")).toBe(1);
  sql.exec("DELETE FROM request_parents");
  expect(count("request_operation_refs")).toBe(0);
});

test("one answer looks at the request once before it records, and once after", async ({
  allow,
  run,
  sql,
  answerCost,
}) => {
  allow("sam", approval);
  for (let i = 0; i < 200; i++)
    store.putRoom(sql, { id: "room-" + i, name: "Room " + i, parentRoomId: null });
  const { once, rows } = answerCost(pending(await run("sam")));
  expect(once).toBeGreaterThan(200);
  // Who answers, what the request is about now, and what is left of it, all from one reading of each map.
  expect(rows).toBeLessThan(2.5 * once);
});

for (const who of ["svc", "repo"])
  test(
    who + " consumes without a human login under its original workflow only",
    async ({ run, allow, approve, room }) => {
      allow(who, approval);
      const id = pending(await run(who));
      approve(id);
      if (who === "repo") {
        expect(await run(who, {}, { oidcRunId: "2" })).toMatchObject({ ok: false });
        expect(
          await run(who, {}, { oidcRunId: "2" }, "command.status", { requestId: "first" }),
        ).toMatchObject({ error: { code: "not-found" } });
      }
      expect(await run(who, {}, { ask: { ...NO_ASK_HINT, noAsk: true } })).toMatchObject({ ok: false });
      expect(room()).toBe("Garden");
      expect(await run(who)).toMatchObject({ ok: true });
      expect(room()).toBe("Orchard");
    },
  );

test("a new share that covers the call lets it run, except by the request ID that already asked", async ({
  run,
  allow,
  approve,
  room,
  count,
}) => {
  allow("sam", approval);
  approve(pending(await run("sam")));
  allow("sam");
  expect(await run("sam")).toMatchObject({
    error: { message: expect.stringContaining("already has an Ask") },
  });
  expect(room()).toBe("Garden");
  expect(await run("sam", { requestId: undefined })).toMatchObject({ ok: true });
  expect(room()).toBe("Orchard");
  expect(count("request_receipts")).toBe(0);
});

test("Pause, stale effects, disabled routes and noAsk prevent writes", async ({
  sql,
  run,
  allow,
  approve,
  state,
  count,
}) => {
  allow("sam", approval);
  state.enabled = false;
  expect(await run("sam")).toMatchObject({ error: { code: "refused" } });
  state.enabled = true;
  expect(await run("sam", {}, { ask: { ...NO_ASK_HINT, noAsk: true } })).toMatchObject({
    error: { code: "approval" },
  });
  expect(count("request_parents")).toBe(0);
  const id = pending(await run("sam"));
  const text = () =>
    JSON.parse(sql.exec<{ frozen: string }>("SELECT frozen FROM request_parents").one().frozen).text;
  expect(text()).toBe("rename the Room Garden to Orchard");
  approve(id);
  store.putMeta(sql, "pause_mode", "pause");
  expect(await run("sam")).toMatchObject({ error: { code: "paused" } });
  store.putMeta(sql, "pause_mode", "off");
  store.putRoom(sql, { id: "garden", parentRoomId: null, name: "Other" });
  expect(pending(await run("sam"))).not.toBe(id);
  expect(count("request_receipts")).toBe(0);
});

test("a verification cannot be discharged by caller.passkey, and people read the new notes and not the intent", async ({
  run,
  allow,
  hooks,
  login,
  sql,
}) => {
  allow("sam", verification);
  const options = { identityRequest: { ...hooks, login: await login() } };
  const id = pending(
    await run(
      "sam",
      options,
      { passkey: true, ask: { ...NO_ASK_HINT, intent: "sensitive" } },
      "card.set_data",
      { cardId: "apple", notes: "private note" },
    ),
  );
  for (const table of ["request_operation_refs", "request_parents", "prompts"])
    expect(JSON.stringify(sql.exec(`SELECT * FROM ${table}`).toArray())).not.toContain("sensitive");
  const frozen = sql.exec<{ frozen: string }>("SELECT frozen FROM request_parents WHERE id=?", id).one();
  expect(JSON.parse(frozen.frozen).text).toBe('change the card Apple: notes "private note"');
});
test("a legacy plain approval retains its duration gate", async ({ sql, run, grant, count }) => {
  store.putWire(sql, { ...grant, id: "legacy", who: "sam", asks: "owner", needsPasskey: false });
  const id = pending(await run("sam", {}, { ask: { ...NO_ASK_HINT, requestedDuration: "1h" } }));
  expect(store.getAsk(sql, id)?.spec).toMatchObject({ requestedDuration: "1h" });
  expect(count("request_parents")).toBe(0);
});

test("another default verification time keeps a single approval in combined approvals", async ({
  sql,
  storage,
  run,
  grant,
  count,
  approve,
  room,
}) => {
  store.putWire(sql, { ...grant, id: "legacy", who: "sam", asks: "owner", needsPasskey: false });
  const { revision, trust } = identitySnapshot(sql);
  changeIdentity(
    storage,
    { revision, trust: { ...trust, defaultAgeMs: 3_600_000 } },
    { extendedWrites: true, supported: () => true, authorize: () => true },
  );
  const id = pending(await run("sam"));
  expect(count("asks")).toBe(0);
  approve(id);
  expect(await run("sam")).toMatchObject({ ok: true });
  expect(room()).toBe("Orchard");
});

test("anonymous retry needs its own continuation even with the exact parent", async ({
  run,
  allow,
  approve,
  hooks,
  sql,
  room,
}) => {
  allow("everyone", approval);
  const result = await run("everyone");
  const id = pending(result);
  if (!("continuation" in result) || !result.continuation) throw Error("Missing continuation");
  const { continuation } = result;
  const options = { identityRequest: { ...hooks, parentId: id } };
  expect(
    JSON.stringify(
      sql.exec("SELECT * FROM request_operation_refs JOIN request_parents ON id=parent").toArray(),
    ),
  ).not.toContain(continuation);
  approve(id);
  expect(await run("everyone", options)).toMatchObject({ ok: false });
  expect(room()).toBe("Garden");
  expect(
    await run("everyone", options, {}, "room.rename", { ...input, _continuation: continuation }),
  ).toMatchObject({ ok: true });
  expect(room()).toBe("Orchard");
});

test("direct tags record a single change, a parent cannot start another, and denied notes never run", async ({
  run,
  allow,
  sql,
  hooks,
  action,
  count,
}) => {
  allow("sam");
  const args = { cardId: "apple", tags: ["disabled"] };
  const tags = () => run("sam", {}, {}, "card.set_tags", args);
  expect(
    await run(
      "sam",
      { identityRequest: { ...hooks, parentId: crypto.randomUUID() } },
      {},
      "card.set_tags",
      args,
    ),
  ).toMatchObject({ ok: false });
  const before = count("changes");
  const original = await tags();
  expect(original).toMatchObject({ ok: true });
  expect(await tags()).toEqual(original);
  expect(count("changes")).toBe(before + 1);
  expect(store.getCard(sql, "apple")?.tags).toEqual(["disabled"]);
  allow("sam", approval);
  const notes = () =>
    run("sam", { requestId: "notes" }, {}, "card.set_data", { cardId: "apple", notes: "private" });
  const id = pending(await notes());
  const { api, response } = action("owner", id, "deny");
  expect(api.answer(response)).toBe(true);
  expect(await notes()).toMatchObject({
    error: { message: expect.stringContaining("Somebody denied this request.") },
  });
  expect(store.getCard(sql, "apple")?.notes).toBe("");
});

test("approved upload rechecks the same bytes and stores no image in the review", async ({
  run,
  allow,
  sql,
  approve,
  count,
}) => {
  allow("svc", approval);
  const base64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==";
  const stage = (bytes: string) =>
    run("svc", {}, {}, "card.stage_icon", { cardId: "apple", contentType: "image/png", base64: bytes });
  const id = pending(await stage(base64));
  expect(
    JSON.stringify(
      sql.exec("SELECT * FROM request_operation_refs JOIN request_parents ON id=parent").toArray(),
    ),
  ).not.toContain(base64);
  approve(id);
  expect(await stage(base64.replace("VEX/", "VEUA"))).toMatchObject({ ok: false });
  expect(count("card_icons")).toBe(0);
  expect(await stage(base64)).toMatchObject({ ok: true, data: { icon: expect.stringMatching(/^image:/) } });
  expect(count("card_icons")).toBe(1);
});

test("legacy verification with approval becomes a single extended request, even on a passkey route", async ({
  run,
  sql,
  grant,
  hooks,
  login,
  count,
  approve,
}) => {
  store.putWire(sql, { ...grant, id: "legacy", who: "sam", asks: "owner", needsPasskey: true });
  const options = { identityRequest: { ...hooks, login: await login() } };
  const id = pending(await run("sam", options, { passkey: true }));
  expect(count("asks")).toBe(0);
  expect(count("request_rows")).toBe(2);
  approve(id);
  expect(await run("sam", options)).toMatchObject({
    identityRequest: true,
    askId: id,
  });
});

test("an equal edit through identity requests adds no change", async ({ allow, run, count }) => {
  allow("sam");
  const rename = () => run("sam", { requestId: undefined });
  expect(await rename()).toMatchObject({ ok: true });
  const before = count("changes");
  expect(await rename()).toMatchObject({ ok: true, data: { changeId: "0" } });
  expect(count("changes")).toBe(before);
});

const second = { kind: "approval", memberId: member("jo"), self: true } as const;
/** A map with one of everything that a change needs, and a share of all of it that asks two people. */
async function twoPeople(f: Awaited<ReturnType<typeof setup>>) {
  const { sql, storage, hooks, grant, run, action } = f;
  store.putMember(sql, {
    id: "jo",
    kind: "leaf",
    verifier: "person",
    externalId: "jo@example.com",
    body: { name: "Jo" },
  });
  store.putWire(sql, {
    ...grant,
    id: "jo",
    who: "jo",
    targetId: KITSHN_ROOM_ID,
    asks: null,
    needsPasskey: false,
  });
  for (const [id, parentRoomId] of [
    ["shed", null],
    ["empty", null],
    ["corner", "garden"],
  ] as const)
    store.putRoom(sql, { id, name: id, parentRoomId });
  const card = (id: string, capabilities: object, placeId: string | null = null) =>
    store.putCard(sql, {
      id,
      name: id,
      roomId: "garden",
      placeId,
      icon: null,
      notes: "",
      links: [],
      tags: [],
      capabilities: Object.fromEntries(
        Object.entries(capabilities).map(([key, config]) => [key, { version: 1, config, grantedBy: null }]),
      ),
    });
  card("box", { place: {} });
  card("attic", { place: {} });
  card("app", { workload: { driver: "compose", project: "app", hostnames: [] } }, "box");
  changeIdentity(
    storage,
    {
      revision: identitySnapshot(sql).revision,
      wires: [
        { ...grant, id: "two", who: "sam", targetId: KITSHN_ROOM_ID, requirements: [approval, second] },
      ],
    },
    { extendedWrites: true, supported: () => true, authorize: () => true },
  );
  store.putWire(sql, {
    ...grant,
    id: "twigs",
    who: "jo",
    targetId: "corner",
    asks: null,
    needsPasskey: false,
  });
  // As the Worker runs a call without the verified login of a page.
  const plain = { identityRequest: undefined, combined: () => deployRequests(hooks) } as object;
  const call = (op: string, args: unknown, who = "sam", requestId?: string) =>
    run(who, { requestId, ...plain }, {}, op, args);
  const yes = (who: string, id: string) => {
    const { api, response } = action(who, id, "approve");
    return api.answer(response);
  };
  const says = (id: string) =>
    JSON.parse(
      sql.exec<{ frozen: string }>("SELECT frozen FROM request_parents WHERE id=?", id).one().frozen,
    ) as {
      text: string;
      effects: string[];
      decision: { headline: string | null };
    };
  return { call, yes, says };
}

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==";
const changes: Record<(typeof mapOperations)[number], object> = {
  "room.rename": { roomId: "garden", name: "Orchard" },
  "member.set": { kind: "set", memberId: null, name: "Crew", memberIds: [] },
  "member.delete": { memberId: "leavers" },
  "card.look": { cardId: "apple", ops: ["jobs.list"] },
  "card.look_end": { cardId: "apple", request: "r1" },
  "card.set_tags": { cardId: "apple", tags: ["archived"] },
  "card.set_data": { cardId: "apple", notes: "ripe" },
  "card.stage_icon": { cardId: "apple", contentType: "image/png", base64: PNG },
  "card.create": { name: "Pear", roomId: "garden", placeId: null, capabilities: {} },
  "card.move": { cardId: "apple", toRoomId: "shed" },
  "card.delete": { cardId: "apple" },
  "card.set_place": { cardId: "app", placeId: "attic" },
  "card.set_capability": { cardId: "apple", capability: "values_meta", config: {} },
  "card.remove_capability": { cardId: "app", capability: "workload" },
  "place.set_ingress": { placeId: "box", ingress: "lan" },
  "place.set_mesh": { placeId: "box", mesh: "loopback" },
  "place.set_local_network": { placeId: "box", localNetwork: "off" },
  "room.create": { name: "Pond", parentRoomId: null },
  "room.move": { roomId: "empty", toParentRoomId: "garden" },
  "room.turn_into_room": { roomId: "corner" },
  "room.delete": { roomId: "empty" },
  "organize.createRoomAndMove": {
    ...samples["organize.createRoomAndMove"],
    cards: [{ cardId: "apple", fromRoomId: "garden" }],
  },
  "change.undo": {},
  "pause.set": { paused: true },
  "wire.share": {
    ...samples["wire.share"],
    targetKind: "card",
    targetId: "apple",
    who: [{ memberId: "leavers" }],
    endsAt: null,
  },
  "wire.set": {
    wireId: null,
    who: "leavers",
    targetKind: "card",
    targetId: "apple",
    level: "view",
    ops: null,
    asks: null,
    needsPasskey: false,
    endsAt: null,
  },
  "wire.delete": { wireId: "twigs" },
};
// `card.look_end` needs the open look of somebody else ("a look inside" in v3-two-approvals-deploys.test.ts), and a Pause
// stops what this test does next (v3-pause-approved.test.ts).
for (const [op, named] of mapOperations
  .filter((op) => op !== "card.look_end" && op !== "pause.set")
  .flatMap((op) => [[op, true] as const, [op, false] as const]))
  test(`${op} asks both people, and runs once after both${named ? ", by its request ID" : ""}`, async (f) => {
    const { call, yes } = await twoPeople(f);
    let args = changes[op];
    if (op === "change.undo") {
      const done = await call("room.rename", { roomId: "shed", name: "Barn" }, "owner");
      if (!("data" in done)) throw Error(JSON.stringify(done));
      args = { changeId: (done.data as { changeId: string }).changeId };
    }
    const before = f.count("changes");
    const written = () => f.count("changes") + f.count("card_icons");
    // A page names its request, and an agent may not.
    const send = () => call(op, args, "sam", named ? "mine" : undefined);
    const id = pending(await send());
    expect(written()).toBe(before);
    expect(yes("owner", id)).toBe(true);
    expect(pending(await send())).toBe(id);
    expect(yes("jo", id)).toBe(true);
    expect(written()).toBe(before);
    const done = await send();
    expect(done).toMatchObject({ ok: true });
    expect(written()).toBe(before + 1);
    // Used up: the same call never runs on these approvals again. Its request ID answers with the same result.
    const again = await send();
    // A share that is there already needs nobody.
    if (named || op === "organize.createRoomAndMove" || op.startsWith("wire.")) expect(again).toEqual(done);
    else expect(again).not.toMatchObject({ ok: true });
    expect(written()).toBe(before + 1);
  });

test("asks nobody for a change that cannot work, or that gives access back", async (f) => {
  const { call } = await twoPeople(f);
  store.putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" }));
  const before = f.count("changes");
  const refused = async (op: string, args: unknown, message: string) => {
    expect(await call(op, args)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining(message) },
    });
    expect(f.count("request_parents"), op).toBe(0);
    expect(f.count("request_operation_refs"), op).toBe(0);
  };
  await refused("room.delete", { roomId: "garden" }, "holds cards");
  await refused("card.delete", { cardId: "box" }, "runs cards");
  await refused("room.rename", { roomId: "private", name: "Mine" }, "keeps its name");
  expect(f.count("changes")).toBe(before);
  // The deleted Card had a share, and Undo would bring it back.
  store.putWire(f.sql, {
    ...f.grant,
    id: "jos",
    targetKind: "card",
    targetId: "apple",
    who: "jo",
    asks: null,
    needsPasskey: false,
  });
  const deleted = await call("card.delete", { cardId: "apple" }, "owner");
  if (!("data" in deleted)) throw Error(JSON.stringify(deleted));
  await refused(
    "change.undo",
    { changeId: (deleted.data as { changeId: string }).changeId },
    "Ask an owner to do this.",
  );
  // A new Room with shares is sharing, also when everybody may see the Room around it.
  store.putWire(f.sql, {
    ...f.grant,
    id: "all",
    who: "everyone",
    level: "view",
    asks: null,
    needsPasskey: false,
  });
  const room = {
    ...samples["organize.createRoomAndMove"],
    parentRoomId: "garden",
    cards: [{ cardId: "app", fromRoomId: "garden" }],
  };
  const share = { who: "jo", level: "view", ops: null, needsPasskey: false, asks: null, endsAt: null };
  await refused("organize.createRoomAndMove", { ...room, wires: [share] }, "Ask an owner to do this.");
  expect(pending(await call("organize.createRoomAndMove", room))).toEqual(expect.any(String));
});

test("names a Room and a person only when both people may see them", async (f) => {
  const { call, says } = await twoPeople(f);
  f.sql.exec("UPDATE members SET body=json_set(body,'$.name','Rob') WHERE id='repo'");
  store.putWire(f.sql, { ...f.grant, id: "rob", who: "repo", asks: null, needsPasskey: false });
  const move = { cardId: "apple", toRoomId: "shed" };
  const open = says(pending(await call("card.move", { ...move, toRoomId: "empty" })));
  expect(open.effects.join("\n")).toContain("Rob");
  expect(open.text).toContain("Apple");
  // Jo now controls only this Card and the Room where it goes.
  f.sql.exec("DELETE FROM wires WHERE id='jo'");
  for (const [targetKind, targetId] of [
    ["card", "apple"],
    ["room", "shed"],
  ] as const)
    store.putWire(f.sql, {
      ...f.grant,
      id: "jo-" + targetId,
      who: "jo",
      targetKind,
      targetId,
      asks: null,
      needsPasskey: false,
    });
  const hidden = says(pending(await call("card.move", move)));
  expect(hidden.effects.join("\n")).not.toContain("Rob");
  expect(hidden.text).toContain("Apple");
  // Rob gets in only once the Card is there, through the Room around it, which Jo does not see either.
  f.sql.exec("UPDATE cards SET room_id='empty' WHERE id='apple'");
  f.sql.exec("UPDATE wires SET target_id='corner' WHERE id='jo-shed'");
  const gains = says(pending(await call("card.move", { ...move, toRoomId: "corner" }))).effects.join("\n");
  expect(gains).toMatch(/repo gains .* on garden/);
  expect(gains).not.toMatch(/Rob|Garden/);
});

test("runs nothing when the finished map is not the one that both people read about", async (f) => {
  const { call, yes, says } = await twoPeople(f);
  store.putCard(f.sql, {
    ...store.getCard(f.sql, "apple")!,
    placeId: "place-edge",
    capabilities: {
      workload: { version: 1, config: { driver: "site" }, grantedBy: null },
      data: { version: 1, config: { uploads: { enabled: true, create: "view" } }, grantedBy: null },
    },
  });
  store.putWire(f.sql, {
    ...f.grant,
    id: "all",
    who: "everyone",
    targetId: "shed",
    level: "view",
    asks: null,
    needsPasskey: false,
  });
  const move = { cardId: "apple", toRoomId: "shed" };
  const id = pending(await call("card.move", move));
  expect(says(id).effects.join("\n")).not.toContain("can start");
  expect([yes("owner", id), yes("jo", id)]).toEqual([true, true]);
  // Strangers could now start this command too. No Wire and no Card changed, so only the run itself can tell.
  new EventEngine(f.storage).putSubscription(
    "sorts",
    member("owner"),
    {
      on: "site.uploaded",
      where: { subject: "apple" },
      runOn: "box",
      handler: { kind: "command", run: "sort-files" },
    } as SubscriptionSpec,
    now,
    now,
  );
  const before = f.count("changes");
  // The same call asks again, and its page says the command.
  const next = pending(await call("card.move", move));
  expect(f.count("changes")).toBe(before);
  expect(store.getCard(f.sql, "apple")?.roomId).toBe("garden");
  expect(next).not.toBe(id);
  expect(says(next).effects.join("\n")).toContain(
    "Anyone on the internet can start a command on box that you cannot read",
  );
});

test("a request ends when its icon is gone, for two approvers and for one", async ({
  run,
  allow,
  action,
  sql,
  grant,
}) => {
  store.putMember(sql, {
    id: "jo",
    kind: "leaf",
    verifier: "person",
    externalId: "jo@example.com",
    body: {},
  });
  const jo = { ...grant, id: "jo", who: "jo", asks: null, needsPasskey: false };
  store.putWire(sql, jo);
  const base64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==";
  const untracked = { requestId: undefined };
  const stage = async () => {
    const input = { cardId: "apple", contentType: "image/png", base64 };
    const result = await run("owner", untracked, {}, "card.stage_icon", input);
    if (!("data" in result)) throw Error(JSON.stringify(result));
    return (result.data as { icon: string }).icon;
  };
  let icon = await stage();
  const change = () => run("sam", untracked, {}, "card.set_data", { cardId: "apple", icon });
  allow("sam", approval, second);
  const id = pending(await change());
  const { api, response } = action("owner", id, "approve");
  expect(api.answer(response)).toBe(true);
  sql.exec("DELETE FROM card_icons");
  // It ended as soon as jo looked, so the next call says what is missing, and asks nobody.
  expect(() => action("jo", id, "approve")).toThrow();
  expect(await change()).toMatchObject({
    error: { code: "invalid", message: "Stage this image for this card first." },
  });
  expect(sql.exec("SELECT 1 FROM request_parents WHERE closed IS NULL").toArray()).toEqual([]);

  icon = await stage();
  sql.exec("DELETE FROM wires WHERE id='grant'");
  store.putWire(sql, { ...grant, id: "one", who: "sam", asks: "owner", needsPasskey: false });
  const asked = pending(await change());
  expect(count(sql, asked)).toBe("pending");
  sql.exec("DELETE FROM card_icons");
  const answer = { askId: asked, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(
    await run("owner", { ...untracked, identityRequest: undefined } as never, {}, "ask.answer", answer),
  ).toMatchObject({ ok: false, error: { message: expect.stringContaining("changed") } });
});
const count = (sql: SqlStorage, id: string) => store.getAsk(sql, id)?.state;

test("a text names a Card only to people who see it, and shows nothing when nobody reads it", async ({
  sql,
  grant,
}) => {
  store.putRoom(sql, { id: "vault", name: "Vault", parentRoomId: null });
  const { capabilities: _, ...apple } = store.getCard(sql, "apple")!;
  store.putCard(sql, { ...apple, id: "sec", name: "Secret Payroll", roomId: "vault", capabilities: {} });
  store.putMember(sql, {
    id: "jo",
    kind: "leaf",
    verifier: "person",
    externalId: "jo@example.com",
    body: {},
  });
  store.putWire(sql, { ...grant, id: "jo", who: "jo", asks: null, needsPasskey: false });
  const graph = loadGraph(sql);
  const names = (...readers: string[]) => askNames(sql, graph, readers.map(member), now, member("sam"));
  const { text, named } = renderCardText({ text: "restart {card}" }, {}, {}, graph, "sec" as never);
  expect(text).toBe('restart "Secret Payroll" (sec)');
  expect(named(names("owner"))).toBe('restart "Secret Payroll"');
  expect(named(names("owner", "jo"))).toBe("restart sec");
  const nobody = names();
  expect([nobody.card("sec").text, nobody.room("vault").text, nobody.member("owner").text]).toEqual([
    "sec",
    "vault",
    "owner",
  ]);
});

/** The same map where one or two people say yes. */
async function people(f: Awaited<ReturnType<typeof setup>>, count: number) {
  const { call, yes, says } = await twoPeople(f);
  const one = { ...f.grant, id: "one", who: "svc", targetId: KITSHN_ROOM_ID, needsPasskey: false } as const;
  if (count === 1) store.putWire(f.sql, { ...one, asks: "owner" });
  const send = (op: string, args: unknown, requestId?: string) =>
    call(op, args, count === 1 ? "svc" : "sam", requestId);
  const page = (id: string): readonly string[] =>
    count === 2
      ? says(id).effects
      : JSON.parse(f.sql.exec<{ spec: string }>("SELECT spec FROM asks WHERE id=?", id).one().spec).effects;
  const approveAll = async (id: string) => {
    if (count === 2) expect([yes("owner", id), yes("jo", id)]).toEqual([true, true]);
    else {
      const answer = { answer: "approve", duration: "once", targetScope: "card", opScope: "op", askId: id };
      expect(await call("ask.answer", answer, "owner")).toMatchObject({ ok: true });
    }
  };
  const own = async (op: string, args: unknown) => {
    const done = await call(op, args, "owner");
    if (!("data" in done)) throw Error(JSON.stringify(done));
    return (done.data as { changeId: string }).changeId;
  };
  return { send, page, says, approveAll, own };
}
const share = (f: Awaited<ReturnType<typeof setup>>, id: string, more: object) =>
  store.putWire(f.sql, { ...f.grant, id, level: "view", asks: null, needsPasskey: false, ...more } as never);
const site = (f: Awaited<ReturnType<typeof setup>>, uploads: object | null) =>
  store.putCard(f.sql, {
    ...store.getCard(f.sql, "apple")!,
    placeId: "place-edge",
    capabilities: {
      workload: { version: 1, config: { driver: "site" }, grantedBy: null },
      ...(uploads && { data: { version: 1, config: { uploads: { ...uploads } }, grantedBy: null } }),
    },
  });
const TO_SHED = { cardId: "apple", toRoomId: "shed" };

for (const count of [1, 2]) {
  const by = count === 1 ? "one person" : "two people";
  for (const requestId of [undefined, "mine"])
    test(`undoes notes and settings once, after ${by}${requestId ? ", by its request ID" : ""}`, async (f) => {
      const { send, approveAll, own } = await people(f, count);
      const keys = (allowInPreviews: boolean) => ({
        cardId: "apple",
        capability: "values_meta",
        config: { allowInPreviews },
      });
      await own("card.set_capability", keys(true));
      for (const changeId of [
        await own("card.set_data", { cardId: "apple", notes: "ripe" }),
        await own("card.set_capability", keys(false)),
      ]) {
        const id = requestId && requestId + changeId;
        const asked = pending(await send("change.undo", { changeId }, id));
        await approveAll(asked);
        expect(await send("change.undo", { changeId }, id)).toMatchObject({ ok: true });
      }
      expect(store.getCard(f.sql, "apple")).toMatchObject({
        notes: "",
        capabilities: { values_meta: { config: { allowInPreviews: true } } },
      });
    });

  const outdated = {
    "a Card arrived in the Room": async (f: Awaited<ReturnType<typeof setup>>, own: Own) => {
      const changeId = await own("room.turn_into_room", { roomId: "corner" });
      return {
        call: ["change.undo", { changeId }] as const,
        meanwhile: () => own("card.create", { ...changes["card.create"], roomId: "corner" }),
        says: "Also affects Pear",
      };
    },
    "somebody switched uploads on": async (f: Awaited<ReturnType<typeof setup>>) => {
      site(f, null);
      share(f, "all", { targetId: "shed", who: "everyone" });
      return {
        call: ["card.move", TO_SHED] as const,
        meanwhile: () => site(f, { enabled: true, create: "view" }),
        says: "Anyone on the internet can upload files to Apple",
      };
    },
    "somebody joined the group": async (f: Awaited<ReturnType<typeof setup>>, own: Own) => {
      if (count === 2) return null;
      store.putMember(f.sql, { id: "crew", kind: "set", body: { name: "Crew" } });
      store.addMemberEdge(f.sql, "crew", "repo");
      share(f, "crews", { targetKind: "card", targetId: "apple", who: "crew" });
      const changeId = await own("wire.delete", { wireId: "crews" });
      return {
        call: ["change.undo", { changeId }] as const,
        meanwhile: () => store.addMemberEdge(f.sql, "crew", "jo"),
        says: "Current recipients (2)",
      };
    },
  };
  type Own = Awaited<ReturnType<typeof people>>["own"];
  for (const [why, prepare] of Object.entries(outdated))
    test(`runs nothing that ${by} did not read about: ${why}`, async (f) => {
      const { page, send, approveAll, own } = await people(f, count);
      const made = await prepare(f, own);
      if (!made) return;
      const [op, args] = made.call;
      const id = pending(await send(op, args, "mine"));
      expect(page(id).join("\n")).not.toContain(made.says);
      await Promise.resolve(made.meanwhile());
      await approveAll(id);
      const before = f.count("changes");
      // The same request ID starts anew, because nothing of the first run stayed.
      const next = pending(await send(op, args, "mine"));
      expect(f.count("changes")).toBe(before);
      expect(next).not.toBe(id);
      expect(page(next).join("\n")).toContain(made.says);
      await approveAll(next);
      expect(await send(op, args, "mine")).toMatchObject({ ok: true });
      expect(f.count("changes")).toBe(before + 1);
    });

  for (const [op, moved] of [
    ["room.delete", "UPDATE rooms SET parent_room_id='garden' WHERE id='empty'"],
    ["card.set_capability", "UPDATE cards SET room_id='shed' WHERE id='apple'"],
    ["card.remove_capability", "UPDATE cards SET place_id='attic' WHERE id='app'"],
  ] as const)
    test(`${op} asks ${by} again when what it changes went elsewhere after the approval`, async (f) => {
      const { send, approveAll } = await people(f, count);
      const id = pending(await send(op, changes[op]));
      await approveAll(id);
      f.sql.exec(moved);
      f.sql.exec("UPDATE meta SET value=value||'x' WHERE key='graph_revision'");
      expect(pending(await send(op, changes[op]))).not.toBe(id);
    });

  test(`asks ${by} again when the address needs a publishing domain that came after the approval`, async (f) => {
    const { send, approveAll } = await people(f, count);
    const config = { driver: "compose", project: "app", hostnames: ["new.example.org"] };
    const address = { cardId: "app", capability: "workload", config };
    const id = pending(await send("card.set_capability", address));
    await approveAll(id);
    const zone = {
      ...store.getCard(f.sql, "attic")!,
      id: "zone-example_org",
      name: "example.org",
      roomId: "shed",
    };
    store.putCard(f.sql, {
      ...zone,
      capabilities: { zone: { version: 1, config: {}, grantedBy: null } },
    });
    expect(pending(await send("card.set_capability", address))).not.toBe(id);
  });

  test(`tells ${by} which address of a Card comes and which one stops`, async (f) => {
    const { page, says, send, approveAll, own } = await people(f, count);
    const to = (host: string) => ({
      cardId: "app",
      capability: "workload",
      config: { driver: "compose", project: "app", hostnames: [host] },
    });
    await own("card.set_capability", to("old.example.org"));
    const id = pending(await send("card.set_capability", to("new.example.org")));
    expect(page(id)).toEqual(
      expect.arrayContaining(["Address: new.example.org", "It stops answering at: old.example.org"]),
    );
    if (count === 2) expect(says(id).decision.headline).toBe("Give app the address new.example.org");
    await approveAll(id);
    expect(await send("card.set_capability", to("new.example.org"))).toMatchObject({ ok: true });
  });

  test(`tells ${by} the address of a Card in each form of its settings, and which one comes first`, async (f) => {
    const { page, says, send, own } = await people(f, count);
    const set = (config: object) => ({
      cardId: "app",
      capability: "workload",
      config: { driver: "compose", project: "app", ...config },
    });
    await own("card.set_capability", set({ address: "https://old.example.org/start" }));
    const lines = page(
      pending(await send("card.set_capability", set({ address: "https://new.example.org/x" }))),
    );
    expect(lines).toContain("Address: new.example.org");
    expect(lines).toContain("It stops answering at: old.example.org");
    const [a, b] = ["a.example.org", "b.example.org"];
    await own("card.set_capability", set({ hostnames: [a, b], address: a }));
    const id = pending(await send("card.set_capability", set({ hostnames: [b, a], address: b })));
    expect(page(id)).toContain(`Address: ${b}, ${a}`);
    expect(page(id).join()).not.toContain("stops answering");
    expect(
      JSON.stringify(count === 2 ? says(id) : f.sql.exec("SELECT spec FROM asks WHERE id=?", id).one()),
    ).toContain(`make ${b} the first address of the card app`);
    if (count === 2) expect(says(id).decision.headline).toBe(`Make ${b} the first address of app`);
  });

  test(`says to ${by} what an upload starts in the new Room, also for a Site that is public already`, async (f) => {
    const { page, send, approveAll } = await people(f, count);
    site(f, { enabled: true, create: "view" });
    share(f, "all", { targetKind: "card", targetId: "apple", who: "everyone" });
    const handler = { kind: "command", run: "sort-files" };
    new EventEngine(f.storage).putSubscription(
      "sorts",
      member("owner"),
      {
        on: "site.uploaded",
        where: { subject: { room: "shed" } },
        runOn: "box",
        handler,
      } as SubscriptionSpec,
      now,
      now,
    );
    const id = pending(await send("card.move", TO_SHED));
    expect(page(id).join("\n")).toMatch(/Anyone on the internet can start .* on box/);
    await approveAll(id);
    expect(await send("card.move", TO_SHED)).toMatchObject({ ok: true });
  });

  test(`says to ${by} that whoever signs in loses a Site`, async (f) => {
    const { page, send } = await people(f, count);
    site(f, null);
    share(f, "login", { targetKind: "card", targetId: "apple", who: KERNEL_SETS.signedIn.id });
    for (const [op, args] of [
      ["card.delete", { cardId: "apple" }],
      ["card.move", { cardId: "apple", toRoomId: "private" }],
    ] as const)
      expect(page(pending(await send(op, args)))).toContain("Anyone who signs in loses view on Apple");
  });
}

test("says nothing about access when Undo brings back a share whose time is over", async (f) => {
  const { page, send, own } = await people(f, 1);
  share(f, "old", { targetKind: "card", targetId: "apple", who: "repo", endsAt: now - 1000 });
  const id = pending(await send("change.undo", { changeId: await own("wire.delete", { wireId: "old" }) }));
  expect(page(id).join("\n")).not.toMatch(/gains|recipients/);
  expect(f.sql.exec("SELECT json_extract(spec,'$.access') AS a FROM asks WHERE id=?", id).one()["a"]).toBe(
    "none",
  );
});

test("runs a new Room with several shares, whose ids are others with each try", async (f) => {
  const { send, approveAll } = await people(f, 1);
  for (let turn = 0; turn < 6; turn++) {
    const wires = ["jo", "repo", "sam", "owner"].map((who) => ({
      who,
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: "owner",
      endsAt: null,
    }));
    const room = {
      ...samples["organize.createRoomAndMove"],
      requestId: crypto.randomUUID(),
      name: "Room " + turn,
      parentRoomId: null,
      cards: [],
      wires,
    };
    await approveAll(pending(await send("organize.createRoomAndMove", room)));
    expect(await send("organize.createRoomAndMove", room)).toMatchObject({ ok: true });
  }
});

test("asks nobody for a Folder in a Folder", async (f) => {
  const { call } = await twoPeople(f);
  const args = { name: "Nested", parentRoomId: "corner" };
  expect(await call("room.create", args, "owner")).toMatchObject({ ok: false, error: expect.anything() });
  expect(await call("room.create", args)).toMatchObject({ ok: false, error: expect.anything() });
  expect(f.count("request_parents")).toBe(0);
});

test("asks nobody to change the network of a Card that is no machine", async (f) => {
  const { call } = await twoPeople(f);
  const args = { placeId: "apple", mesh: "loopback" };
  expect(await call("place.set_mesh", args, "owner")).toMatchObject({ ok: false, error: expect.anything() });
  expect(await call("place.set_mesh", args)).toMatchObject({ ok: false, error: expect.anything() });
  expect(f.count("request_parents")).toBe(0);
});

for (const requestId of ["first", undefined])
  test(`an approved request survives when the default verification time goes back, ${requestId ? "by" : "without"} its request ID`, async (f) => {
    store.putWire(f.sql, { ...f.grant, id: "legacy", who: "sam", asks: "owner", needsPasskey: false });
    const age = (defaultAgeMs: number) => {
      const { revision, trust } = identitySnapshot(f.sql);
      changeIdentity(
        f.storage,
        { revision, trust: { ...trust, defaultAgeMs } },
        { extendedWrites: true, supported: () => true, authorize: () => true },
      );
    };
    age(3_600_000);
    const options = { requestId, identityRequest: { ...f.hooks, login: await f.login() } };
    const id = pending(await f.run("sam", options));
    expect(f.approve(id)).toBe(true);
    age(600_000);
    const result = await f.run("sam", options);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(f.room()).toBe("Orchard");
  });

test("the open request of a visitor survives another default verification time", async (f) => {
  store.putWire(f.sql, { ...f.grant, id: "legacy", who: "everyone", asks: "owner", needsPasskey: false });
  const first = await f.run("everyone");
  if (!("continuation" in first) || first.continuation?.length !== 36)
    throw Error("Expected ordinary request");
  const { revision, trust } = identitySnapshot(f.sql);
  changeIdentity(
    f.storage,
    { revision, trust: { ...trust, defaultAgeMs: 3_600_000 } },
    { extendedWrites: true, supported: () => true, authorize: () => true },
  );
  const retry = await f.run("everyone", {}, {}, "room.rename", {
    ...input,
    _continuation: first.continuation,
  });
  expect(retry, JSON.stringify("error" in retry ? retry.error : retry.ok)).toMatchObject({
    askId: first.askId,
  });
});

for (const page of [true, false])
  test(`a change finds its approvals with another request ID, ${page ? "from a page" : "from the CLI"}`, async (f) => {
    const { call, yes } = await twoPeople(f);
    const args = { cardId: "apple", tags: ["archived"] };
    const send = (requestId: string = crypto.randomUUID()) =>
      page
        ? f.run("sam", { requestId }, {}, "card.set_tags", args)
        : call("card.set_tags", args, "sam", requestId);
    const id = pending(await send("first"));
    expect(pending(await send())).toBe(id);
    expect([yes("owner", id), yes("jo", id)]).toEqual([true, true]);
    const done = await send("second");
    expect(done).toMatchObject({ ok: true });
    // The run that did it answers again. The one that only asked does not run on the same approvals.
    expect(await send("second")).toEqual(done);
    expect(await send("first")).not.toMatchObject({ ok: true });
    expect(pending(await send())).not.toBe(id);
    expect(f.count("changes")).toBe(1);
  });

test("a second page finishes the request that another one made", async (f) => {
  const { yes } = await twoPeople(f);
  const login = await f.login();
  const page = (requestId: string, parentId?: string) =>
    f.run("sam", { requestId, identityRequest: { ...f.hooks, login, ...(parentId ? { parentId } : {}) } });
  const id = pending(await page("one"));
  expect(pending(await page("two"))).toBe(id);
  expect([yes("owner", id), yes("jo", id)]).toEqual([true, true]);
  const result = await page("two", id);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  expect(f.count("changes")).toBe(1);
});

test("a new Room for Cards finds its approvals with another request ID", async (f) => {
  const { call, yes } = await twoPeople(f);
  const op = "organize.createRoomAndMove";
  const send = (requestId: string) => call(op, { ...changes[op], requestId });
  const id = pending(await send("first"));
  expect([yes("owner", id), yes("jo", id)]).toEqual([true, true]);
  const result = await send("second");
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  expect(f.count("changes")).toBe(1);
});

test("a named request that is about something else is refused", async (f) => {
  const { yes } = await twoPeople(f);
  const login = await f.login();
  const page = (requestId: string, args: object, parentId?: string) =>
    f.run(
      "sam",
      { requestId, identityRequest: { ...f.hooks, login, ...(parentId ? { parentId } : {}) } },
      {},
      "room.rename",
      args,
    );
  const id = pending(await page("one", input));
  expect([yes("owner", id), yes("jo", id)]).toEqual([true, true]);
  expect(await page("two", { ...input, name: "Other" }, id)).toMatchObject({
    ok: false,
    error: { code: "refused" },
  });
  expect(f.count("changes")).toBe(0);
});

/** A machine in the Garden, whose daemon answers as `state` says. Owner and Rita both have to approve what Sam runs. */
function machine({ sql, hooks, run, allow, action }: Awaited<ReturnType<typeof setup>>) {
  store.putMember(sql, {
    id: "rita",
    kind: "leaf",
    verifier: "person",
    externalId: "rita@example.com",
    body: {},
  });
  store.putWire(sql, {
    id: "rita",
    who: "rita",
    targetKind: "room",
    targetId: "garden",
    level: "control",
    ops: null,
    endsAt: null,
    asks: null,
    needsPasskey: false,
  });
  store.putCard(sql, card("studio", { roomId: "garden", capabilities: { place: {} } }));
  store.putCard(sql, card("keys", { roomId: "garden" }));
  const key = (name: string) =>
    store.putValue(sql, { cardId: "keys", key: name, value: "sealed", encrypted: true, setAt: now } as never);
  key("STRIPE_KEY");
  store.putMeta(sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "on" }));
  const by = (id: string) => ({ kind: "approval", memberId: member(id), self: true }) as const;
  allow("sam", by("owner"), by("rita"));
  const state = {
    online: true,
    lost: false,
    checks: true,
    scripts: null as string | null,
    started: [] as { env?: object }[],
    onInject: () => {},
  };
  const exec = {
    zone: "example.com",
    host: "home.example.com",
    connected: () => state.online,
    startJob: async (_place: string, _job: JobId, spec: object) => {
      state.started.push(spec);
      if (state.lost) throw new UnconfirmedJobRequest("no answer");
      return { code: 0, signal: null, stdout: "", stderr: "", truncated: false };
    },
    osUser: () => "shop",
    checksInput: () => state.checks,
    scriptProblem: () => state.scripts,
    inject: async () => {
      state.onInject();
      return { values: { STRIPE_KEY: "x" }, secretKeys: ["STRIPE_KEY"] };
    },
    holds: async () => (on: RunsOn) => deployRequests(hooks).holds(on),
  } as unknown as ExecRuntime;
  const call = (args: object = {}, requestId = "first") =>
    run("sam", { exec, requestId }, {}, "exec.run", {
      cardId: "studio",
      ...("script" in args ? {} : { argv: ["npm", "run", "db:migrate"] }),
      env: { DATABASE_URL: "sensitive" },
      secrets: ["keys"],
      detach: true,
      ...args,
    });
  const approve = (id: string, ...who: string[]) => {
    for (const each of who) {
      const { api, response } = action(each, id, "approve");
      expect(api.answer(response)).toBe(true);
    }
  };
  const jobs = () => sql.exec<{ state: string }>("SELECT state FROM jobs").toArray();
  return { state, exec, call, approve, key, jobs };
}

test("a command waits for both people, runs exactly once, and asks again the next time", async (f) => {
  const { state, call, approve, jobs } = machine(f);
  const id = pending(await call());
  approve(id, "owner");
  expect(pending(await call())).toBe(id);
  expect([state.started.length, jobs().length]).toEqual([0, 0]);
  approve(id, "rita");
  expect(state.started).toHaveLength(0);
  expect(await call()).toMatchObject({ ok: true, data: { kind: "started" } });
  // A lost reply: the same call again says that it ran, and starts nothing.
  expect(await call()).toMatchObject({ ok: false, error: { message: expect.stringMatching("committed") } });
  expect([state.started.length, jobs().length]).toEqual([1, 1]);
  expect(pending(await call({}, "second"))).not.toBe(id);
  expect(state.started).toHaveLength(1);
});

test("one approver gets the same request for a command as several", async (f) => {
  const { state, exec, call, approve, jobs } = machine(f);
  f.allow("sam", { kind: "approval", memberId: member("owner"), self: true });
  const combined = () => deployRequests(f.hooks);
  for (const [requestId, identityRequest] of [
    ["login", f.hooks],
    ["agent", undefined],
  ] as const) {
    const options = { exec, requestId, combined, identityRequest } as object;
    const send = (how: object = { wait: true }) =>
      f.run("sam", options, {}, "exec.run", { cardId: "studio", argv: ["ls", requestId], ...how });
    const id = pending(await send());
    expect(requestCommand(f.sql, id).command?.argv).toEqual(["ls", requestId]);
    approve(id, "owner");
    expect(await send()).toMatchObject({ ok: true, data: { kind: "done" } });
  }
  expect([state.started.length, jobs().length, f.count("asks")]).toEqual([2, 2, 0]);
  // Nobody waits for this one, so its approval starts it, as before. Without combined approvals nothing changes.
  pending(await call({}, "detached"));
  pending(await call({ detach: false, wait: true }, "off"));
  expect([f.count("asks"), state.started.length]).toEqual([2, 2]);
});

test("a script shows whole, and its approvals count for exactly this one", async (f) => {
  const { state, call, approve } = machine(f);
  const text = "#!/usr/bin/env python3\nprint('hi')\n";
  const script = { text, name: "deploy.py", args: ["staging"] };
  const send = (other: object = {}, id = "one") => call({ script: { ...script, ...other } }, id);
  const id = pending(await send());
  const { command } = requestCommand(f.sql, id);
  expect(command?.argv).toEqual(["/usr/bin/env", "python3", text, "staging"]);
  expect(command?.script).toEqual({ at: 2, name: "deploy.py" });
  approve(id, "owner", "rita");
  const others = [{ text: text + " " }, { args: ["production"] }, { args: [] }, { name: "x.py" }];
  for (const [at, other] of others.entries()) {
    expect(await send(other)).toMatchObject({ ok: false });
    expect(pending(await send(other, `other-${at}`))).not.toBe(id);
  }
  expect(state.started).toEqual([]);
  expect(await send()).toMatchObject({ ok: true, data: { kind: "started" } });
  expect(state.started).toMatchObject([
    { argv: ["/usr/bin/env", "python3", "deploy.py", "staging"], script: { at: 2, text } },
  ]);
  // History and the list of Jobs name the program and never the script.
  expect(f.sql.exec("SELECT summary FROM jobs").toArray()).toEqual([{ summary: "script with python3" }]);
});

test("a machine that comes back older while kitshn reads the stores gets no script", async (f) => {
  const { state, call, approve } = machine(f);
  const script = { text: "ls\n", args: ["x"] };
  approve(pending(await call({ script })), "owner", "rita");
  state.onInject = () => void (state.scripts = "Update kitshn on it.");
  const result = await call({ script });
  expect([state.started, result.ok]).toEqual([[], false]);
});

test("a machine that connects as an older one after the plan gets no script", async (f) => {
  const { state, exec, call, approve } = machine(f);
  const script = { text: "ls\n", args: ["x"] };
  approve(pending(await call({ script, secrets: [] })), "owner", "rita");
  state.scripts = "Update kitshn on it.";
  // Away while the plan is made, and back before the call goes out.
  let first = true;
  (exec as unknown as { connected: () => boolean }).connected = () => (first ? (first = false) : true);
  const result = await call({ script, secrets: [] });
  expect([state.started, result.ok]).toEqual([[], false]);
});

test("a machine that takes no script is named before anybody is asked", async (f) => {
  const { state, call } = machine(f);
  state.scripts = "Update kitshn on it.";
  expect(await call({ script: { text: "ls" } })).toMatchObject({
    ok: false,
    error: { code: "invalid", message: "Update kitshn on it." },
  });
  expect(f.count("asks")).toBe(0);
  expect(await call()).toMatchObject({ ok: false, askId: expect.any(String) });
});

test("another value of a variable is another command, and never runs on the approvals of the first", async (f) => {
  const { state, call, approve } = machine(f);
  const env = (NODE_OPTIONS: string) => ({ env: { NODE_OPTIONS } });
  const id = pending(await call(env("--trace-warnings"), "one"));
  approve(id, "owner", "rita");
  expect(pending(await call(env("--require=/tmp/x.js"), "two"))).not.toBe(id);
  // Also under the ID of the approved call.
  expect(await call(env("--require=/tmp/x.js"), "one")).toMatchObject({ ok: false });
  expect(state.started).toHaveLength(0);
  expect(await call(env("--trace-warnings"), "one")).toMatchObject({ ok: true });
});

test("an http Action makes its call once after everybody approved", async (f) => {
  const { approve, jobs } = machine(f);
  const ring = {
    kind: "http",
    title: "Ring",
    level: "control",
    method: "POST",
    url: "https://bell.example.org/",
  };
  store.putCard(f.sql, card("bell", { roomId: "garden", capabilities: { actions: { ring } } }));
  const calls: unknown[] = [];
  const httpActions = {
    reserved: () => ({ hosts: [], zones: [] }),
    fetch: async (...sent: unknown[]) => {
      calls.push(sent);
      return new Response("ok");
    },
    holds: async () => (on: RunsOn) => deployRequests(f.hooks).holds(on),
  } as never;
  const act = () =>
    f.run("sam", { httpActions, requestId: "ring" }, {}, "action.run", { cardId: "bell", action: "ring" });
  const id = pending(await act());
  approve(id, "owner", "rita");
  expect(calls).toHaveLength(0);
  expect(await act()).toMatchObject({ ok: true, data: { exitCode: 0, stderr: "" } });
  expect(calls).toHaveLength(1);
  expect(jobs().map(({ state }) => state)).toEqual(["succeeded"]);
  expect(await act()).toMatchObject({ ok: false });
  expect(calls).toHaveLength(1);
});

test("the request shows the command alone, and no value of a variable or a key", async (f) => {
  const { call } = machine(f);
  const id = pending(await call());
  expect(requestCommand(f.sql, id).command).toEqual({
    argv: ["npm", "run", "db:migrate"],
    facts: [
      { label: "Machine", value: "studio" },
      { label: "As the user", value: "shop" },
      { label: "Folder", value: "the home folder" },
      { label: "Every key of keys", value: "STRIPE_KEY (not shown: what they hold when it runs counts)" },
      { label: "What it runs", value: "programs and scripts as they are at that moment" },
      { label: "Goes on", value: "when the one who asked is gone" },
      { label: "Starts", value: "when the one who asked sends it again" },
      { label: "Input", value: "none" },
    ],
    variables: ["DATABASE_URL"],
    input: "none",
  });
  for (const table of ["request_operation_refs", "request_parents"])
    expect(JSON.stringify(f.sql.exec(`SELECT * FROM ${table}`).toArray())).not.toMatch(/sensitive|sealed/);
});

test("what changed before the start asks again or says why, and starts nothing", async (f) => {
  const { state, call, approve, key, jobs } = machine(f);
  let id = pending(await call());
  approve(id, "owner", "rita");
  // The store has one more key than the page showed.
  key("NEW_KEY");
  const next = pending(await call());
  expect(next).not.toBe(id);
  id = next;
  approve(id, "owner", "rita");
  state.online = false;
  expect(await call()).toMatchObject({ ok: false, error: { code: "offline" } });
  // The approvals wait for the machine.
  state.online = true;
  // Somebody takes the share away while the keys are read, right before the machine would start it.
  state.onInject = () => f.sql.exec("DELETE FROM wires WHERE id='rita'");
  expect(await call()).toMatchObject({
    ok: false,
    error: { message: expect.stringMatching(/changed before dispatch\. .* The next call asks again\.$/) },
  });
  expect(state.started).toHaveLength(0);
  expect(jobs().map((job) => job.state)).toEqual(["failed"]);
  expect(requestCommand(f.sql, id).ran).toBe("refused");
});

test("an Action asks for its command, and again when its app or its definition changed", async (f) => {
  const { state, exec, approve } = machine(f);
  const app = (activeRelease: string | null, timeoutMs = 60_000) =>
    store.putCard(
      f.sql,
      card("shop", {
        roomId: "garden",
        placeId: "studio",
        capabilities: {
          workload: { driver: "compose", ...(activeRelease ? { deploy: { activeRelease } } : {}) },
          actions: {
            migrate: {
              title: "Migrate",
              level: "control",
              service: "web",
              run: ["npm", "run", "migrate"],
              timeoutMs,
            },
          },
        },
      }),
    );
  app(null);
  const act = (requestId: string) =>
    f.run("sam", { exec, requestId }, {}, "action.run", {
      cardId: "shop",
      action: "migrate",
      detach: true,
    });
  const facts = (id: string) =>
    Object.fromEntries(requestCommand(f.sql, id).command!.facts.map(({ label, value }) => [label, value]));
  const seen = [pending(await act("one"))];
  expect(facts(seen[0]!)).toMatchObject({
    Machine: "studio",
    Service: "web",
    // The daemon only starts it: Docker runs it in the service.
    "As the user": "the one that the service sets",
    Folder: "the one that the service sets",
    Variables: "also those of the running app",
    "What it runs": "programs and scripts as they are at that moment",
    "Stops after": "1 minute",
  });
  for (const change of [() => app("v1"), () => app("v2"), () => app("v2", 120_000)]) {
    approve(seen.at(-1)!, "owner", "rita");
    change();
    const next = pending(await act("one"));
    expect(seen).not.toContain(next);
    seen.push(next);
  }
  expect(facts(seen.at(-1)!)).toMatchObject({
    "What it runs": "programs and scripts as this version of the app holds them",
    "Stops after": "2 minutes",
  });
  expect(state.started).toHaveLength(0);
  approve(seen.at(-1)!, "owner", "rita");
  expect(await act("one")).toMatchObject({ ok: true, data: { kind: "started" } });
  expect(await act("one")).toMatchObject({ ok: false });
  expect(state.started).toHaveLength(1);
});

test("only a command inside of an app says that the version of the app pins what it runs", async (f) => {
  const { exec } = machine(f);
  const runs = async (service?: string) => {
    store.putCard(
      f.sql,
      card("shop", {
        roomId: "garden",
        placeId: "studio",
        capabilities: {
          workload: { driver: "compose", deploy: { activeRelease: "v1" } },
          actions: {
            tidy: { title: "Tidy", level: "control", run: ["./tidy.sh"], ...(service && { service }) },
          },
        },
      }),
    );
    const id = pending(
      await f.run("sam", { exec, requestId: service ?? "host" }, {}, "action.run", {
        cardId: "shop",
        action: "tidy",
        wait: true,
      }),
    );
    return requestCommand(f.sql, id).command!.facts.find(({ label }) => label === "What it runs")?.value;
  };
  expect(await runs()).toBe("programs and scripts as they are at that moment");
  expect(await runs("web")).toBe("programs and scripts as this version of the app holds them");
});

test("a command that waits gets no input that nobody asked for", async (f) => {
  const { call, approve } = machine(f);
  const key = "a".repeat(43);
  const session = (more: object, id: string) => call({ detach: false, key, stdin: true, ...more }, id);
  const offered = { stdinByDefault: "drop" };
  // A file would be lost, so nobody is asked.
  expect(await session({ stdinByDefault: "refuse" }, "file")).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("--stdin-file <path>") },
  });
  expect(f.count("request_parents")).toBe(0);
  const asked = await session(offered, "one");
  // The client says so before anybody waits.
  expect(asked).toMatchObject({ withoutInput: true });
  const id = pending(asked);
  expect(requestCommand(f.sql, id).command?.input).toBe("none");
  expect(requestCommand(f.sql, id).command?.facts).toContainEqual({ label: "Input", value: "none" });
  approve(id, "owner", "rita");
  // The client learns that it sends nothing.
  expect(await session(offered, "two")).toMatchObject({ ok: true, data: { kind: "session", stdin: false } });
  const stdin = f.sql.exec("SELECT json_extract(spec,'$.stdin') AS stdin FROM passes").one()["stdin"];
  expect(stdin).toBe(0);
  // Somebody asked for it, so the page says so.
  const typed = pending(await session({}, "three"));
  expect(typed).not.toBe(id);
  expect(requestCommand(f.sql, typed).command?.input).toBe("typed");
});

test("a file as input shows its size and digest, and another one asks again", async (f) => {
  const { call, approve, state } = machine(f);
  const file = (sha256: string) => ({
    detach: false,
    key: "a".repeat(43),
    stdin: true,
    input: { bytes: 3, sha256: sha256.repeat(64) },
  });
  // An older machine would start the command with whatever arrives, so nobody is asked.
  state.checks = false;
  expect(await call(file("a"), "old")).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("Update kitshn on it") },
  });
  expect(f.count("request_parents")).toBe(0);
  state.checks = true;
  const id = pending(await call(file("a"), "one"));
  expect(requestCommand(f.sql, id).command?.input).toEqual({ bytes: 3, sha256: "a".repeat(64) });
  approve(id, "owner", "rita");
  expect(pending(await call(file("b"), "two"))).not.toBe(id);
  expect(await call(file("a"), "three")).toMatchObject({ ok: true, data: { kind: "session" } });
  // The machine gets what it has to compare.
  const spec = JSON.parse(f.sql.exec<{ spec: string }>("SELECT spec FROM passes").one().spec) as object;
  expect(spec).toMatchObject({ stdin: true, input: { bytes: 3, sha256: "a".repeat(64) } });
});

test("a command that needs no approval gets its input as before", async (f) => {
  const { exec } = machine(f);
  const answer = await f.run("owner", { exec, combined: () => deployRequests(f.hooks) }, {}, "exec.run", {
    cardId: "studio",
    argv: ["cat"],
    key: "a".repeat(43),
    stdin: true,
    stdinByDefault: "refuse",
  });
  expect(answer).toMatchObject({ ok: true, data: { kind: "session" } });
  expect((answer as { data: object }).data).not.toHaveProperty("stdin");
  expect(f.sql.exec("SELECT json_extract(spec,'$.stdin') AS stdin FROM passes").one()["stdin"]).toBe(1);
});

test("the page of an http Action shows its call, and another body asks again", async (f) => {
  const { approve } = machine(f);
  const bell = (body: string) =>
    store.putCard(
      f.sql,
      card("bell", {
        roomId: "garden",
        capabilities: {
          actions: {
            ring: {
              kind: "http",
              title: "Ring the bell",
              level: "control",
              method: "POST",
              url: "https://bell.example.org/ring",
              headers: { "x-loud": "yes" },
              body,
            },
          },
        },
      }),
    );
  bell("one");
  const calls: unknown[] = [];
  const httpActions = {
    reserved: () => ({ hosts: [], zones: [] }),
    holds: async () => deployRequests(f.hooks).holds,
    fetch: async (...sent: unknown[]) => {
      calls.push(sent);
      return new Response("ok");
    },
  } as never;
  const act = () =>
    f.run("sam", { httpActions, requestId: "ring" }, {}, "action.run", { cardId: "bell", action: "ring" });
  const id = pending(await act());
  expect(requestCommand(f.sql, id).command).toEqual({
    argv: ["POST", "https://bell.example.org/ring"],
    http: true,
    facts: [
      { label: "Action", value: "Ring the bell" },
      { label: "Who calls", value: "kitshn itself, not a machine" },
      { label: "Headers", value: "x-loud (their values are not shown)" },
      { label: "Sends a text", value: "a template of 3 characters, not shown" },
      { label: "Stops after", value: "15 seconds" },
    ],
    variables: [],
    input: "none",
  });
  approve(id, "owner", "rita");
  // As long as before, so the page looks the same. The approval still covers it.
  bell("two");
  const next = pending(await act());
  expect(next).not.toBe(id);
  approve(next, "owner", "rita");
  expect(await act()).toMatchObject({ ok: true });
  expect(calls).toHaveLength(1);
});

test("nobody is asked for a command on a machine that is offline", async (f) => {
  const { state, call } = machine(f);
  state.online = false;
  expect(await call()).toMatchObject({ ok: false, error: { code: "offline" } });
  expect(f.count("request_parents")).toBe(0);
});

test("a machine that gives no answer gets no second start", async (f) => {
  const { state, call, approve, jobs } = machine(f);
  const id = pending(await call());
  approve(id, "owner", "rita");
  state.lost = true;
  expect(await call()).toMatchObject({ ok: false, error: { unconfirmed: true } });
  expect(requestCommand(f.sql, id).ran).toBe("unsure");
  state.lost = false;
  expect(await call()).toMatchObject({ ok: false });
  expect([state.started.length, jobs().length]).toEqual([1, 1]);
});

test("each input of a command changes what its request shows", async ({ sql }) => {
  const at = {
    machine: "studio",
    user: "shop",
    folder: null,
    home: "home",
    version: null,
  } as unknown as Parameters<typeof commandPage>[4];
  const names = askNames(sql, loadGraph(sql), member("owner"), now, member("sam"));
  type Input = Parameters<typeof commandPage>[3] & { argv: string[]; env: Record<string, string> };
  const page = ({ argv, env, ...rest }: Input) =>
    JSON.stringify(
      commandPage(sql, argv, Object.keys(env), rest, {
        ...at,
        folder: rest.cwd,
        notify: rest.notify ? "always" : "never",
      })(names),
    );
  const base: Input = { argv: ["ls"], env: {}, cwd: null, secrets: [], stdin: false };
  const other: Record<string, unknown> = {
    argv: ["ls", "-a"],
    env: { A: "1" },
    cwd: "/app",
    secrets: ["apple"],
    stdin: true,
    wait: true,
    timeoutMs: 5000,
    detach: true,
    notify: true,
    input: { bytes: 3, sha256: "0".repeat(64) },
  };
  // The card is the machine of the page. The key belongs to one Session, and its Pass binds it. A script takes the place
  // of `argv`, and "a script shows whole" is its test.
  const elsewhere = ["cardId", "key", "stdinByDefault", "script"];
  for (const op of ["exec.run", "action.run"] as const)
    for (const field of Object.keys(execOps[op].input.fields)) {
      // An Action has these in its definition, or they are part of its command line.
      if (elsewhere.includes(field) || ["action", "params"].includes(field)) continue;
      expect(other, field).toHaveProperty(field);
      // Only a run that waits has this limit.
      const from = field === "timeoutMs" ? { ...base, wait: true } : base;
      expect(page({ ...from, [field]: other[field] }), field).not.toBe(page(from));
    }
});

async function approvedSession(f: Awaited<ReturnType<typeof setup>>, extra: object = {}) {
  const { exec, call, approve } = machine(f);
  const pair = await newSessionKey();
  const key = await jwkThumbprint(await exportSessionJwk(pair.publicKey));
  const send = () => call({ key, detach: false, secrets: [], ...extra });
  const id = pending(await send());
  approve(id, "owner", "rita");
  const result = await send();
  if (!result.ok) throw Error(JSON.stringify(result));
  const grant = result.data as SessionGrant;
  const { jobId, placeId, pass: passId } = grant;
  const nonce = "local-test";
  const proof = await proveSession(pair, { jobId, placeId, passId, nonce });
  const redeem = (protocol = "") =>
    redeemPass(
      f.storage,
      placeId,
      { passId, nonce, proof },
      now,
      {
        inject: exec.inject,
        holds: exec.holds,
        goesOn: async () => () => false,
      },
      protocol,
    );
  return { id, jobId, placeId, redeem };
}

test("a Session keeps its valid request until one of the approvers loses access", async (f) => {
  const { id, jobId, placeId, redeem } = await approvedSession(f);
  expect(await redeem()).toMatchObject({ ok: true });
  startedJob(f.sql, jobId);
  const holds = deployRequests(f.hooks).holds;
  const revoked = () => revokedJobs(f.sql, loadGraph(f.sql), now, holds).get(placeId) ?? [];
  expect(holds(allOf(id))).toBe(true);
  expect
    .soft(store.getJob(f.sql, jobId)?.progress)
    .toMatchObject({ request: id, sessions: [{ request: id }] });
  expect.soft(revoked()).toEqual([]);
  f.sql.exec("DELETE FROM wires WHERE id='rita'");
  expect(holds(allOf(id))).toBe(false);
  expect(revoked()).toEqual([jobId]);
  endJob(f.sql, jobId, { code: 0, signal: null }, now);
  expect(store.getJob(f.sql, jobId)?.progress).toMatchObject({ request: id });
  expect(requestCommand(f.sql, id).ran).toBe("well");
});

test("unredeemed Pass cannot report that the process ran and was stopped", async (f) => {
  const { id, jobId } = await approvedSession(f);
  expect(store.getJob(f.sql, jobId)?.state).toBe("queued");
  expect(requestCommand(f.sql, id).ran).toBe("waits");
  expect(prunePasses(f.sql, now + 61000)).toHaveLength(1);
  expect(requestCommand(f.sql, id).ran).toBe("unused");
});

test("approved http Action actually reaches the pretend service and links its result", async (f) => {
  const { approve } = machine(f);
  const ping = { kind: "http", title: "Ping", level: "use", url: "https://up.example.org/", method: "GET" };
  store.putCard(f.sql, card("site", { roomId: "garden", capabilities: { actions: { ping } } }));
  let sent = 0;
  const httpActions = {
    reserved: () => ({ hosts: [], zones: [] }),
    readKey: async () => "",
    holds: async () => deployRequests(f.hooks).holds,
    fetch: async () => {
      sent++;
      return new Response("OK");
    },
  };
  const send = () => f.run("sam", { httpActions }, {}, "action.run", { cardId: "site", action: "ping" });
  const id = pending(await send());
  approve(id, "owner", "rita");
  const result = await send();
  expect.soft(result).toMatchObject({ ok: true, data: { exitCode: 0 } });
  expect.soft(sent).toBe(1);
  expect(requestCommand(f.sql, id).ran).toBe("well");
});

test("concurrent retries with the same and other IDs start just one job after rebuilding Sessions", async (f) => {
  const { call, approve, jobs, state, exec } = machine(f);
  const id = pending(await call());
  approve(id, "owner", "rita");
  const { sessions } = f.hooks;
  const identityRequest = { ...f.hooks, sessions: new Sessions(f.storage, sessions.auth, sessions.now) };
  const retry = (requestId: string) =>
    f.run("sam", { exec, identityRequest, requestId }, {}, "exec.run", {
      cardId: "studio",
      argv: ["npm", "run", "db:migrate"],
      env: { DATABASE_URL: "sensitive" },
      secrets: ["keys"],
      detach: true,
    });
  const results = await Promise.all(["first", "first", "other"].map(retry));
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  expect([jobs().length, state.started.length]).toEqual([1, 1]);
});

test("caller env is bound, a rotation of an existing store value is live", async (f) => {
  const { call, approve, state } = machine(f);
  const id = pending(await call());
  approve(id, "owner", "rita");
  const changed = { env: { DATABASE_URL: "other" } };
  expect(await call(changed)).toMatchObject({ ok: false });
  expect(pending(await call(changed, "other"))).not.toBe(id);
  expect(state.started).toHaveLength(0);
  store.putValue(f.sql, {
    cardId: "keys",
    key: "STRIPE_KEY",
    value: "rotated",
    encrypted: true,
    setAt: now + 1,
  } as never);
  expect(await call()).toMatchObject({ ok: true });
  expect(state.started).toHaveLength(1);
});

test("a late report settles an uncertain start, and a second end cannot change it", async (f) => {
  const { call, approve, state } = machine(f);
  const id = pending(await call());
  approve(id, "owner", "rita");
  state.lost = true;
  expect(await call()).toMatchObject({ ok: false, error: { unconfirmed: true } });
  const job = f.sql.exec<{ id: string }>("SELECT id FROM jobs").one().id;
  expect(requestCommand(f.sql, id).ran).toBe("unsure");
  startedJob(f.sql, job);
  expect(requestCommand(f.sql, id).ran).toBe("runs");
  endJob(f.sql, job, { code: 1, signal: null }, now);
  endJob(f.sql, job, { code: 0, signal: null }, now + 1);
  expect(requestCommand(f.sql, id).ran).toBe("badly");
  expect(store.getJob(f.sql, job)?.progress).toMatchObject({ request: id });
});

test("a change of machine asks anew and starts nothing on the previous approval", async (f) => {
  const { exec, approve, state } = machine(f);
  store.putCard(f.sql, card("other", { roomId: "garden", capabilities: { place: {} } }));
  const app = (placeId: string) =>
    store.putCard(
      f.sql,
      card("app", {
        roomId: "garden",
        placeId,
        capabilities: {
          actions: { check: { title: "Check", level: "control", run: ["echo", "ok"] } },
        },
      }),
    );
  app("studio");
  const send = () => f.run("sam", { exec }, {}, "action.run", { action: "check", cardId: "app", wait: true });
  const id = pending(await send());
  approve(id, "owner", "rita");
  app("other");
  const next = pending(await send());
  expect(next).not.toBe(id);
  expect(requestCommand(f.sql, next).command?.facts).toContainEqual({ label: "Machine", value: "other" });
  expect(state.started).toHaveLength(0);
});

test("the pre-dispatch check still enforces the reviewed key set", async (f) => {
  const { exec, approve, state, key } = machine(f);
  const runtime = {
    ...exec,
    inject: async () => {
      key("ADDED");
      return { values: { STRIPE_KEY: "x", ADDED: "y" }, secretKeys: ["STRIPE_KEY", "ADDED"] };
    },
  };
  const send = () =>
    f.run("sam", { exec: runtime }, {}, "exec.run", {
      cardId: "studio",
      argv: ["env"],
      secrets: ["keys"],
      wait: true,
    });
  const id = pending(await send());
  approve(id, "owner", "rita");
  await send();
  expect(state.started).toHaveLength(0);
});

test("an app version changing between a Pass and its use cannot start the approved Action", async (f) => {
  const { exec, approve } = machine(f);
  const app = (activeRelease: string) =>
    store.putCard(
      f.sql,
      card("shop", {
        roomId: "garden",
        placeId: "studio",
        capabilities: {
          workload: { driver: "compose", deploy: { activeRelease } },
          actions: { check: { title: "Check", level: "control", run: ["npm", "test"], service: "web" } },
        },
      }),
    );
  app("v1");
  const pair = await newSessionKey();
  const key = await jwkThumbprint(await exportSessionJwk(pair.publicKey));
  const send = () => f.run("sam", { exec }, {}, "action.run", { action: "check", cardId: "shop", key });
  const id = pending(await send());
  approve(id, "owner", "rita");
  const result = await send();
  if (!result.ok) throw Error(JSON.stringify(result));
  const { jobId, placeId, pass: passId } = result.data as SessionGrant;
  app("v2");
  const nonce = "local-test";
  const proof = await proveSession(pair, { jobId, placeId, passId, nonce });
  const redeemed = await redeemPass(f.storage, placeId, { passId, nonce, proof }, now, {
    inject: exec.inject,
    holds: exec.holds,
    goesOn: async () => () => false,
  });
  expect(redeemed.ok).toBe(false);
});

test("a wait timeout following a start report cannot mean the command never started", async (f) => {
  const { exec, approve } = machine(f);
  const runtime = {
    ...exec,
    startJob: async (_place: unknown, jobId: JobId) => {
      startedJob(f.sql, jobId);
      throw Error("the command ran longer than 5000 ms, so it was stopped");
    },
  };
  const send = () =>
    f.run("sam", { exec: runtime }, {}, "exec.run", {
      cardId: "studio",
      argv: ["sleep", "10"],
      wait: true,
      timeoutMs: 5000,
    });
  const id = pending(await send());
  approve(id, "owner", "rita");
  await send();
  expect(requestCommand(f.sql, id).ran).toBe("runs");
  // The report of the machine decides.
  const job = f.sql.exec<{ id: string }>("SELECT id FROM jobs").one().id;
  endJob(f.sql, job, { code: null, signal: "TERM" }, now);
  expect(requestCommand(f.sql, id).ran).toBe("badly");
});

test("a new Session key with the same request ID is currently rejected by the receipt", async (f) => {
  const { call, approve } = machine(f);
  const send = (key: string) => call({ key, detach: false, secrets: [] });
  const id = pending(await send("a".repeat(43)));
  approve(id, "owner", "rita");
  const result = await send("b".repeat(43));
  expect(result).toMatchObject({
    ok: false,
    error: { code: "invalid", message: expect.stringContaining("different command") },
  });
});

test("with combined approvals off the ordinary Ask should not depend on undisplayed key names", async (f) => {
  const { exec } = machine(f);
  f.allow("sam", { kind: "approval", memberId: member("owner"), self: true });
  store.putMeta(f.sql, IDENTITY_SWITCH_KEY, JSON.stringify({ state: "off" }));
  const send = () =>
    f.run("sam", { exec, identityRequest: undefined, combined: () => null } as object, {}, "exec.run", {
      cardId: "studio",
      argv: ["ls"],
      secrets: ["keys"],
      wait: true,
    });
  const id = pending(await send());
  const ask = store.getAsk(f.sql, id)!;
  expect(ask.state).toBe("pending");
  expect.soft(ask.spec).not.toHaveProperty("command");
  f.sql.exec('DELETE FROM "values" WHERE card_id=? AND key=?', "keys", "STRIPE_KEY");
  expect(pending(await send())).toBe(id);
});

test("approval holds after sign-out but stops at Pause, lockdown or loss of share", async (f) => {
  const { exec, approve } = machine(f);
  const login = await f.login();
  const send = () =>
    f.run("sam", { exec, identityRequest: { ...f.hooks, login } }, {}, "exec.run", {
      cardId: "studio",
      argv: ["ls"],
      detach: true,
    });
  const id = pending(await send());
  approve(id, "owner", "rita");
  expect(await send()).toMatchObject({ ok: true });
  const holds = () => deployRequests(f.hooks).holds(allOf(id));
  expect(holds()).toBe(true);
  const { sessions } = f.hooks;
  sessions.end(sessions.ending([sessions.starter(login.sessionRef).login], "sam", ""));
  expect(holds()).toBe(true);
  for (const mode of ["pause", "lockdown"]) {
    store.putMeta(f.sql, "pause_mode", mode);
    expect(holds()).toBe(false);
  }
  store.putMeta(f.sql, "pause_mode", "off");
  expect(holds()).toBe(true);
  f.sql.exec("DELETE FROM wires WHERE id='grant'");
  expect(holds()).toBe(false);
});

test("a fresh request ID with a new Session key can use the same approval", async (f) => {
  const { call, approve } = machine(f);
  const send = (key: string, requestId: string) => call({ key, detach: false, secrets: [] }, requestId);
  const id = pending(await send("a".repeat(43), "first"));
  approve(id, "owner", "rita");
  expect(await send("b".repeat(43), "second")).toMatchObject({ ok: true });
});

test("preview rows are not additional injected variables", async (f) => {
  const { key, call } = machine(f);
  key("preview:STRIPE_KEY");
  const id = pending(await call());
  expect(requestCommand(f.sql, id).command?.facts).toContainEqual({
    label: "Every key of keys",
    value: "STRIPE_KEY (not shown: what they hold when it runs counts)",
  });
});

test("an existing approval does not survive caller share removal during injection", async (f) => {
  const { call, approve, state } = machine(f);
  const id = pending(await call());
  approve(id, "owner", "rita");
  state.onInject = () => {
    f.sql.exec("DELETE FROM wires WHERE id='grant'");
  };
  expect(await call()).toMatchObject({ ok: false });
  expect(state.started).toHaveLength(0);
  expect(requestCommand(f.sql, id).ran).toBe("refused");
});

test("a request-backed gate schedules loss of an approver's timed Wire", async (f) => {
  const { call, approve } = machine(f);
  const expiry = now + 30_000;
  f.sql.exec("UPDATE wires SET ends_at=? WHERE id='rita'", expiry);
  const id = pending(await call());
  approve(id, "owner", "rita");
  expect(await call()).toMatchObject({ ok: true });
  const sessions = f.hooks.sessions;
  const holds = deployRequests(f.hooks).holds;
  const atExpiry = new Sessions(f.storage, sessions.auth, () => expiry);
  expect(holds(allOf(id))).toBe(true);
  expect(deployRequests({ ...f.hooks, sessions: atExpiry }).holds(allOf(id))).toBe(false);
  // Supply the gate as it should look once redemption copies the request.
  const gate = {
    caller: "sam",
    passkey: false,
    request: id,
    requirements: [{ targetKind: "card", targetId: "studio" as CardId, level: "control", op: "exec.run" }],
  } as const;
  const p = currentProjection(f.sql)!;
  const policy = p.schedule(now, now + 120_000, (at) =>
    p.compileOffline((graph) => gatePasses(graph, gate, at, holds)),
  );
  expect(policy).toMatchObject({ current: true, transitions: [{ at: expiry, value: false }] });
});

test("a lost end after a wait timeout cannot leave a running service Action forever", async (f) => {
  const { exec, approve } = machine(f);
  const runtime = {
    ...exec,
    startJob: async (_place: unknown, job: JobId) => {
      startedJob(f.sql, job);
      throw Error("the command ran longer than 5000 ms, so it was stopped");
    },
  };
  store.putCard(
    f.sql,
    card("shop", {
      roomId: "garden",
      placeId: "studio",
      capabilities: {
        workload: { driver: "service" },
        actions: { check: { title: "Check", level: "control", run: ["sleep", "10"] } },
      },
    }),
  );
  const send = () =>
    f.run("sam", { exec: runtime }, {}, "action.run", {
      cardId: "shop",
      action: "check",
      wait: true,
      timeoutMs: 5000,
    });
  const id = pending(await send());
  approve(id, "owner", "rita");
  await send();
  expect(requestCommand(f.sql, id).ran).toBe("runs");
  const future = now + 120 * 86_400_000;
  store.pruneHistory(f.sql, future);
  const job = f.sql.exec<{ state: string }>("SELECT state FROM jobs").toArray()[0];
  expect.soft(job?.state).not.toBe("running");
  expect(activeServiceAction(f.sql, loadGraph(f.sql).cards.get("shop" as CardId)!, "check", future)).toBe(
    false,
  );
});

test("a stop frees a Job whose end nobody reported, and no other one", async (f) => {
  const { exec, approve } = machine(f);
  let answer = "";
  const runtime = {
    ...exec,
    startJob: async (_place: unknown, job: JobId) => {
      startedJob(f.sql, job);
      throw Error("the command ran longer than 5000 ms, so it was stopped");
    },
    stopJob: async () => {
      throw Error(answer);
    },
  };
  const send = () =>
    f.run("sam", { exec: runtime }, {}, "exec.run", {
      cardId: "studio",
      argv: ["sleep", "10"],
      wait: true,
      timeoutMs: 5000,
    });
  const id = pending(await send());
  approve(id, "owner", "rita");
  await send();
  const job = f.sql.exec<{ id: string }>("SELECT id FROM jobs").one().id;
  const stop = () =>
    f.run("sam", { exec: runtime, requestId: crypto.randomUUID() }, {}, "jobs.stop", {
      cardId: "studio",
      jobId: job,
    });
  // Another problem of the machine says nothing about the Job.
  answer = "the machine is busy";
  expect(await stop()).toMatchObject({ ok: false });
  expect(requestCommand(f.sql, id).ran).toBe("runs");
  answer = `no Job ${job} runs on this machine`;
  expect(await stop()).toMatchObject({ ok: true });
  expect(requestCommand(f.sql, id).ran).toBe("lost");
});

test("a Wire expiring during injection is checked again at the time of redemption", async (f) => {
  const { exec, call, approve } = machine(f);
  const expires = now + 20_000;
  f.sql.exec("UPDATE wires SET ends_at=? WHERE id='rita'", expires);
  const pair = await newSessionKey();
  const key = await jwkThumbprint(await exportSessionJwk(pair.publicKey));
  const send = () => call({ key, detach: false });
  const id = pending(await send());
  approve(id, "owner", "rita");
  const result = await send();
  if (!result.ok) throw Error(JSON.stringify(result));
  const { jobId, placeId, pass: passId } = result.data as SessionGrant;
  const nonce = "test";
  const proof = await proveSession(pair, { jobId, placeId, passId, nonce });
  let time = now;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => time);
  try {
    const { sessions } = f.hooks;
    const current = new Sessions(f.storage, sessions.auth, () => time);
    const holds = deployRequests({ ...f.hooks, sessions: current }).holds;
    const redeemed = await redeemPass(f.storage, placeId, { passId, nonce, proof }, now, {
      holds: async () => holds,
      goesOn: async () => () => false,
      inject: async (...args) => {
        time = expires + 1;
        return exec.inject(...args);
      },
    });
    expect(holds(allOf(id)), "authority after the key read").toBe(false);
    expect(redeemed.ok, "approval has expired by redemption").toBe(false);
  } finally {
    clock.mockRestore();
  }
});

test("an unconfirmed dispatch stays uncertain when queued history is swept", async (f) => {
  const { call, approve, state } = machine(f);
  const id = pending(await call());
  approve(id, "owner", "rita");
  state.lost = true;
  await call();
  expect(requestCommand(f.sql, id).ran).toBe("unsure");
  store.pruneHistory(f.sql, now + 2 * 86_400_000);
  expect(requestCommand(f.sql, id).ran).toBe("unsure");
});

test("redeeming the Pass is not a start report", async (f) => {
  const { id, jobId, redeem } = await approvedSession(f);
  expect(await redeem()).toMatchObject({ ok: true });
  expect(store.getJob(f.sql, jobId)?.state).toBe("queued");
  expect(requestCommand(f.sql, id).ran).toBe("starts");
  startedJob(f.sql, jobId);
  expect(requestCommand(f.sql, id).ran).toBe("runs");
});

test("an older machine gets no script when the Session opens", async (f) => {
  const { redeem } = await approvedSession(f, { script: { text: "ls" } });
  expect(await redeem("4.23.0")).toMatchObject({
    ok: false,
    error: expect.stringContaining("Update kitshn"),
  });
  expect(await redeem("4.24.0")).toMatchObject({
    ok: true,
    job: { spec: { script: { at: 1, text: "ls" } } },
  });
});

test("checks the version of the machine when the Session opens, not only when somebody asked", async (f) => {
  const { redeem } = await approvedSession(f, { stdin: true, input: { bytes: 0, sha256: "0".repeat(64) } });
  for (const version of ["4.19.0", "4.20.0"])
    expect(await redeem(version)).toMatchObject({
      ok: false,
      error: expect.stringContaining("Update kitshn"),
    });
  expect(await redeem("4.21.0")).toMatchObject({ ok: true });
});
