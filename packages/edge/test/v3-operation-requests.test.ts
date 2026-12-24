import {
  KITSHN_ROOM_ID,
  mapOperations,
  type MemberId,
  type RequestAction,
  type SubscriptionSpec,
  type WireRequirement,
} from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { SignJWT, generateKeyPair } from "jose";
import { expect, it } from "vitest";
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
      const tracked = trackSql(sql);
      const store = { sql: tracked.sql, transactionSync: <T>(run: () => T) => storage.transactionSync(run) };
      work(new Sessions(store, s.auth, s.now));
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
  expect(await run("sam", options)).toMatchObject({ ok: true, data: { changeId: expect.any(String) } });
  expect(room()).toBe("Orchard");
  expect(await run("sam", options)).toMatchObject({
    ok: false,
    receipt: { requestId: id, outcome: "confirmed" },
    error: { code: "refused" },
  });
  expect(await run("sam", options, {}, "command.status", { requestId: "first" })).toMatchObject({
    ok: true,
    data: { outcome: "confirmed", result: null },
  });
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
  // Who answers, what the request is about now, and what is left of it.
  expect(rows).toBeLessThan(3.5 * once);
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

test("untracked pending retry never falls through to a new direct grant", async ({
  run,
  allow,
  approve,
  room,
  count,
}) => {
  allow("sam", approval);
  const opts = { requestId: undefined };
  const id = pending(await run("sam", opts));
  approve(id);
  allow("sam");
  expect(await run("sam", opts)).toMatchObject({
    error: { message: expect.stringContaining("decides on changed") },
  });
  expect(room()).toBe("Garden");
  expect(count("request_parents")).toBe(1);
});

test("Pause, stale effects, disabled routes and noAsk prevent writes", async ({
  sql,
  run,
  allow,
  hooks,
  approve,
  state,
  count,
}) => {
  allow("sam", approval);
  state.enabled = false;
  expect(await run("sam")).toMatchObject({ error: { code: "refused" } });
  state.enabled = true;
  expect(await run("sam", {}, { ask: { ...NO_ASK_HINT, noAsk: true } })).toMatchObject({
    error: { code: "refused" },
  });
  expect(await run("sam", {}, {}, "room.delete", { roomId: "garden" })).toMatchObject({
    error: { code: "refused" },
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
  const opts = { requestId: "second", identityRequest: hooks };
  approve(pending(await run("sam", opts)));
  store.putRoom(sql, { id: "garden", parentRoomId: null, name: "Other" });
  expect(await run("sam", opts)).toMatchObject({
    error: { message: expect.stringContaining("decides on changed") },
  });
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
    };
  return { call, yes, says };
}

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==";
const changes: Record<(typeof mapOperations)[number], object> = {
  "room.rename": { roomId: "garden", name: "Orchard" },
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
  "room.create": { name: "Pond", parentRoomId: null },
  "room.move": { roomId: "empty", toParentRoomId: "garden" },
  "room.turn_into_room": { roomId: "corner" },
  "room.delete": { roomId: "empty" },
  "organize.createRoomAndMove": {
    ...samples["organize.createRoomAndMove"],
    cards: [{ cardId: "apple", fromRoomId: "garden" }],
  },
  "change.undo": {},
};
for (const [op, named] of mapOperations.flatMap((op) => [[op, true] as const, [op, false] as const]))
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
    expect(await send()).toMatchObject({ ok: true });
    expect(written()).toBe(before + 1);
    // Used up: the same call never runs on these approvals again.
    expect(await send()).not.toMatchObject({ ok: true });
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
  expect(await call("card.move", move)).toMatchObject({
    ok: false,
    error: { message: expect.stringMatching(/decides on changed.*Send it again/) },
  });
  expect(f.count("changes")).toBe(before);
  expect(store.getCard(f.sql, "apple")?.roomId).toBe("garden");
  // The same call asks again, and its page says the command.
  const next = pending(await call("card.move", move));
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
