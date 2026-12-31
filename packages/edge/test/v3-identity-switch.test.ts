import { endReturn, putReturned } from "../src/v3/kernel/closed.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { Copies } from "../src/v3/kernel/copies.ts";
import { BOOKMARK_KEY, MOVE_KEY, moveAtOnce, moveDue, moveWaits } from "../src/v3/kernel/identity-move.ts";
import type { InstallationRead } from "../src/v3/shared/reads.ts";
import { identitySwitchState } from "../src/v3/kernel/identity-switch.ts";
import { writeDevices } from "../src/v3/kernel/parity.ts";
import { testClock } from "./clock.ts";
import { copiedRows } from "./copy.ts";
import {
  KITSHN_ROOM_ID,
  LEASE_MS,
  PRIVATE_ROOM_ID,
  dropManifest,
  line,
  type AskDecision,
  type AskId,
  type MemberId,
  type RequestView,
  type SiteDrop,
} from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, afterEach, expect, it, vi } from "vitest";
import { IDENTITY_SWITCH_KEY, PROJECTION_DRAIN_KEY } from "../src/v3/db/identity-migration.ts";
import { olderKitshn, pauseModeOf } from "../src/v3/kernel/op.ts";
import { identitySnapshot } from "../src/v3/db/identity-store.ts";
import { changeIdentity, type IdentityChange } from "./change-identity.ts";
import {
  addMemberEdge,
  getAsk,
  getMeta,
  identityEnabled,
  LAST_REPORTS_KEY,
  leafIdOf,
  putCard,
  putMember,
  putMeta,
  deleteMeta,
  putPluginKv,
  putRoom,
  getRoom,
  putWire,
  recentChanges,
  type StoredPolicyWire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { PASSKEY_TRUST_KEY, passkeyTrustedFrom } from "../src/v3/identity/passkey-trust.ts";
import { clientGrants } from "../src/v3/kernel/client-grants.ts";
import { ConnectBridge } from "../src/v3/kernel/connect.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { DAEMON_EXPOSURES_KIND } from "../src/v3/kernel/hosts.ts";
import { machineProjectionMode } from "../src/v3/kernel/external-projection.ts";
import { COMPLETION_GRACE_MS, type IdentityStatus } from "../src/v3/kernel/identity-switch.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { exactly } from "./members.ts";

const settings = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: "home.example.com",
  KITSHN_ZONE: "example.com",
  ACCESS_ADMIN_AUD: "admin",
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_PASSKEY_AUD: "step",
  KITSHN_V3_RECONCILE: "1",
  CLOUDFLARE_API_TOKEN: "test",
  CLOUDFLARE_ACCOUNT_ID: "account",
  CLOUDFLARE_ZONE_ID: "zone",
};
const origin = "https://" + settings.KITSHN_HOST;
const DRAIN_MS = LEASE_MS + 5000;

afterEach(() => vi.restoreAllMocks());

const admin = {
  id: "admin",
  targetKind: "room" as const,
  targetId: KITSHN_ROOM_ID,
  level: "control" as const,
  who: "owner" as MemberId,
  ops: null,
  endsAt: null,
  asks: null,
  needsPasskey: false,
};

/** The live Access app and policy of the passkey login, as the installer makes them. */
function stubCloudflare() {
  stubAccessCerts();
  const live = { down: false, hangs: false, session: "10m", mfa: undefined as unknown, onRead: () => {} };
  const stub = vi.mocked(globalThis.fetch);
  const certs = stub.getMockImplementation()!;
  stub.mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "api.cloudflare.com") return certs(input, init);
    live.onRead();
    if (live.hangs) return new Promise<Response>(() => {});
    if (live.down) return new Response("down", { status: 503 });
    const page = (row: object) =>
      Response.json({
        success: true,
        errors: [],
        result: [row],
        result_info: { page: 1, count: 1, total_count: 1, total_pages: 1 },
      });
    if (url.pathname.endsWith("/access/organizations"))
      return live.mfa === "refused"
        ? Response.json({ success: false, errors: [{ message: "no" }], result: null }, { status: 403 })
        : Response.json({ success: true, errors: [], result: { name: "team", mfa_config: live.mfa } });
    if (url.pathname.endsWith("/access/apps"))
      return page({
        id: "app",
        name: "kitshn passkey",
        domain: settings.KITSHN_HOST + "/op/passkey",
        aud: "step",
        type: "self_hosted",
        path_cookie_attribute: true,
        session_duration: live.session,
        policies: [{ id: "p", decision: "allow" }],
      });
    if (url.pathname.endsWith("/access/policies"))
      return page({
        id: "p",
        name: "kitshn fresh passkey",
        decision: "allow",
        mfa_config: { session_duration: "10m", allowed_authenticators: ["security_key"] },
      });
    // The reconciler of the alarm runs too. It has nothing to do with the switch, and its failure only retries.
    return Response.json({ success: false, errors: [{ message: "Not stubbed" }] }, { status: 400 });
  });
  return live;
}

type Answer =
  | { ok: true; data: IdentityStatus }
  | { ok: false; error: { code: string; message: string } }
  | { ok: false; askId: string };

/** `object` is the one that workerd made for this storage. Its settings lack the passkey login, so its alarm, which is due
 * at once, would end a start before the map under test completes it. */
async function fixture(object: object, state: DurableObjectState, more: Partial<typeof settings> = {}) {
  Object.assign(object, { alarm: async () => {} });
  const live = stubCloudflare();
  const clock = testClock();
  const machines = new Map<string, boolean | null>();
  vi.spyOn(ConnectBridge.prototype, "speaksIdentity").mockImplementation((id) => machines.get(id) ?? null);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const map = new ProductionKitshnV3(state, { ...settings, ...more });
  const { sql } = state.storage;
  for (const id of ["owner", "sam"])
    putMember(sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  putMember(sql, { kind: "leaf", id: "bot", verifier: "token", externalId: "bot-client", body: {} });
  putWire(sql, admin);
  const bindings = { ...settings, ...more, KITSHN: { getByName: () => map } as unknown as V3Env["KITSHN"] };
  /** `age`: how many seconds ago the login was issued. */
  const fetchAs = async (person: string, path: string, init: RequestInit = {}, age = 0) => {
    const claims = ["bot", "pad"].includes(person)
      ? { common_name: person + "-client" }
      : { email: person + "@example.com" };
    const passkey = path.startsWith("/op/passkey/");
    const token = await accessToken(passkey ? "step" : "admin", claims, {
      issuedAt: Math.floor(Date.now() / 1000) - age,
      // An approval never outlives the login that gave it.
      expiresAt: Math.floor(Date.now() / 1000) + (passkey ? 600 : 3600),
    });
    return worker.fetch(
      new Request(origin + path, {
        ...init,
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": token,
          ...(init.headers as Record<string, string>),
        },
      }),
      bindings,
    );
  };
  const cookies = new Map<string, string>();
  /** The page of a request in the new system, with a login of its own. */
  const identity = async (person: string, path: string, body: object) => {
    const post = (to: string, content: object, cookie?: string) =>
      fetchAs(person, to, {
        method: "POST",
        body: JSON.stringify(content),
        headers: { origin, ...(cookie && { cookie }) },
      });
    if (!cookies.has(person)) {
      const login = await post("/api/identity/capabilities", { version: 1 });
      cookies.set(person, login.headers.get("set-cookie")!.split(";")[0]!);
    }
    return post(path, body, cookies.get(person)!);
  };
  const view = async (person: string, id: string) =>
    (
      await (
        await identity(person, "/api/identity/inbox", { opened: id })
      ).json<{ requests?: RequestView[] }>()
    ).requests?.find((each) => each.id === id);
  /** Says yes to a request in the new system, and verifies where it has to. null: it is an ordinary request. */
  const answersNew = async (person: string, passkey: boolean, askId: string): Promise<Answer | null> => {
    if (getAsk(sql, askId as AskId)) return null;
    const refused = { ok: false, error: { code: "refused", message: "Not for them." } } as const;
    const row = (await view(person, askId))?.rows.find(({ actions }) => actions.includes("approve"));
    if (!row) return refused;
    const response = { requestId: askId, rowId: row.id, nonce: row.nonce, action: "approve" };
    const { requirements = [] } = await (
      await identity(person, "/api/identity/requirements", { response })
    ).json<{ requirements?: { id: string }[] }>();
    let said = await identity(person, "/api/identity/respond", { response });
    if (said.status === 409 && requirements[0] && passkey) {
      const challenge = { response, requirement: requirements[0].id, purpose: "access" };
      const { nonce } = await (
        await identity(person, "/api/identity/challenge", challenge)
      ).json<{ nonce: string }>();
      await identity(person, "/op/passkey/identity/respond", { ...challenge, nonce });
      // The page then sends its answer again.
      said = await identity(person, "/api/identity/respond", { response });
    }
    return said.ok ? { ok: true, data: {} as IdentityStatus } : refused;
  };
  const op = async (
    name: string,
    input: unknown,
    { passkey = true, person = "owner", age = 0 } = {},
  ): Promise<Answer> =>
    (name === "ask.answer" ? await answersNew(person, passkey, (input as { askId: string }).askId) : null) ??
    (
      await fetchAs(
        person,
        (passkey ? "/op/passkey/" : "/op/") + name,
        {
          method: "POST",
          body: JSON.stringify(input),
        },
        age,
      )
    ).json<Answer>();
  const status = async (passkey = false) => {
    const answer = await op("identity.status", {}, { passkey });
    if (!answer.ok) throw new Error(JSON.stringify(answer));
    return answer.data;
  };
  /** A reviewed sharing change. */
  const share = (...wires: NonNullable<IdentityChange["wires"]>) =>
    changeIdentity(
      state.storage,
      { revision: identitySnapshot(sql).revision, wires },
      { extendedWrites: true, supported: () => true, authorize: () => true },
    );
  return {
    share,
    shares: () => identitySnapshot(sql).wires.filter((wire) => "requirements" in wire),
    /** The next step that kitshn takes by itself, when it is due. */
    start: async () => {
      clock.passes(Math.max(0, (moveDue(sql) ?? 0) - Date.now()));
      await map.alarm();
      return (await status()).state;
    },
    /** The first alarm starts the move, and the one after the wait ends it. */
    turnOn: async () => {
      await map.alarm();
      expect(identitySwitchState(sql)).toBe("starting");
      clock.passes(DRAIN_MS);
      await map.alarm();
      expect(identitySwitchState(sql)).toBe("on");
    },
    live,
    machines,
    map,
    sql,
    storage: state.storage,
    op,
    status,
    identity,
    view,
    fetchAs,
    advance: clock.passes,
    history: () => recentChanges(sql, 20).map((change) => change.summary),
  };
}
/** A Wire that needs an approval of each approver, and a recent passkey login if asked. */
const combined = (
  approvers: string[],
  rest: Partial<Omit<StoredPolicyWire, "asks" | "needsPasskey" | "requirements">> = {},
  recentPasskey = false,
  self = true,
): StoredPolicyWire => ({
  id: "all",
  targetKind: "room",
  targetId: "garden",
  who: "bot",
  level: "view",
  ops: null,
  endsAt: null,
  ...rest,
  requirements: [
    ...approvers.map((id) => ({ kind: "approval" as const, memberId: id as MemberId, self })),
    ...(recentPasskey
      ? [{ kind: "verification" as const, methods: ["access-passkey"], maxAgeMs: 600_000 }]
      : []),
  ],
});
const MINUTE = 60_000;
const approve = (answer: Answer) => {
  if (answer.ok || !("askId" in answer)) throw new Error(JSON.stringify(answer));
  return {
    askId: answer.askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  };
};
const scenario = (name: string, test: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) =>
  it(name, () =>
    runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (object, state) =>
      test(await fixture(object, state)),
    ),
  );
/** Its machines had their minute to come back after the update. */
const afterMinute = ({ sql }: { sql: SqlStorage }) =>
  putMeta(sql, MOVE_KEY, JSON.stringify({ due: 1, from: Date.now() }));
const place = (id: string) => card(id, { capabilities: { place: {} } });
const codes = (status: IdentityStatus) => status.blockers.map((each) => each.code);

scenario("starts, waits for the machine leases, and turns on by the alarm", async (f) => {
  expect(await f.status()).toEqual({
    state: "off",
    readyAt: null,
    blockers: [],
    startNotes: [],
    movesAt: 1,
  });
  await f.map.alarm();
  const started = await f.status();
  expect(started).toEqual({
    state: "starting",
    readyAt: expect.any(Number),
    blockers: [],
    startNotes: [],
    movesAt: null,
  });
  // Another alarm keeps the deadline.
  await f.map.alarm();
  expect(await f.status()).toEqual(started);
  expect(identityEnabled(f.sql)).toBe(false);
  expect(await f.map.identityUiEnabled()).toBe(false);

  f.advance(DRAIN_MS);
  await f.map.alarm();
  expect(await f.status()).toMatchObject({ state: "on", readyAt: null, blockers: [] });
  expect(identityEnabled(f.sql)).toBe(true);
  expect(await f.map.identityUiEnabled()).toBe(true);
  await f.map.alarm();
  expect(f.history()).toEqual([
    "Turned on combined approvals and trusted devices",
    "Started turning on combined approvals and trusted devices",
  ]);
  expect(copiedRows(f.sql).meta.map((row) => row["key"])).not.toContain(IDENTITY_SWITCH_KEY);
});

scenario("a changed passkey policy stops passkey calls, but not a Pause", async (f) => {
  putWire(f.sql, { ...admin, needsPasskey: true });
  // Before the first start, the login alone counts, as it always did.
  f.live.session = "24h";
  expect(await f.op("room.create", { name: "Before", parentRoomId: null })).toMatchObject({
    ok: true,
  });
  f.live.session = "10m";
  // A look at Cloudflare counts for a minute.
  f.advance(MINUTE);
  await f.turnOn();
  const create = (name: string, age = 0) => f.op("room.create", { name, parentRoomId: null }, { age });
  expect(await create("Garden")).toMatchObject({ ok: true });
  // The Access app of a longer session still signs a valid token.
  expect(await create("Shed", 11 * 60)).toMatchObject({ ok: false, error: { code: "passkey" } });

  f.advance(60_000);
  f.live.session = "24h";
  expect(await create("Shed")).toMatchObject({
    ok: false,
    error: { code: "refused", message: expect.stringMatching(/installer/) },
  });
  f.advance(60_000);
  f.live.down = true;
  expect(await create("Shed")).toMatchObject({ ok: false, error: { code: "offline" } });

  expect(await f.op("pause.set", { paused: true })).toMatchObject({ ok: true });
  expect(await f.op("pause.set", { paused: true, lockdown: true })).toMatchObject({ ok: true });
  // An ordinary Pause after a lockdown gives access back, as a resume does.
  expect(await f.op("pause.set", { paused: true })).toMatchObject({ ok: false });
  expect(await f.op("pause.set", { paused: false })).toMatchObject({ ok: false });
  expect(await f.op("identity.status", {})).toMatchObject({ ok: true });

  f.live.down = false;
  f.live.session = "10m";
  f.advance(60_000);
  expect(await f.op("pause.set", { paused: false })).toMatchObject({ ok: true });
});

scenario("a person or device that a combined Wire asks stays until the Wire asks another", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  const made = await f.op("member.set", {
    kind: "leaf",
    memberId: null,
    name: "Alice",
    verifier: "person",
    externalId: "alice@example.com",
  });
  expect(made).toMatchObject({ ok: true });
  const { memberId: alice, changeId } = (made as unknown as { data: { memberId: string; changeId: string } })
    .data;
  putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } });
  addMemberEdge(f.sql, "crew", "sam");
  f.share(combined([alice, "crew", "bot"], { who: "owner" }));
  const held = { ok: false, error: { code: "invalid", message: expect.stringMatching(/Wires all\./) } };
  const drop = (memberId: string) => f.op("member.delete", { memberId });
  expect(await drop(alice)).toMatchObject(held);
  // The last leaf of a set that the Wire asks.
  expect(await drop("sam")).toMatchObject(held);
  expect(await f.op("device.revoke", { memberId: "bot" })).toMatchObject(held);
  expect(await f.op("change.undo", { changeId })).toMatchObject({ ok: false });
  expect(f.shares()).toHaveLength(1);

  f.share({ id: "all", delete: true });
  expect(await drop("sam")).toMatchObject({ ok: true });
  expect(await f.op("device.revoke", { memberId: "bot" })).toMatchObject({ ok: true });
  expect(await f.op("change.undo", { changeId })).toMatchObject({ ok: true });
});

scenario("a change of people never leaves a combined Wire that nobody can approve", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  for (const id of ["alice", "bob"])
    putMember(f.sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  putMember(f.sql, { kind: "leaf", id: "pad", verifier: "token", externalId: "pad-client", body: {} });
  const group = (memberId: string, memberIds: string[]) =>
    f.op("member.set", { kind: "set", memberId, ...exactly(f.sql, memberId, memberIds) });
  for (const [id, ids] of [
    ["crew", ["sam", "alice"]],
    ["pads", ["pad"]],
  ] as const) {
    putMember(f.sql, { kind: "set", id, body: { name: id } });
    for (const each of ids) addMemberEdge(f.sql, id, each);
  }
  f.share(combined(["sam", "crew"]), combined(["pads"], { id: "pads" }));
  const held = { ok: false, error: { code: "invalid", message: expect.stringMatching(/every approval/) } };
  // Sam alone would have to give both approvals.
  expect(await f.op("member.delete", { memberId: "alice" })).toMatchObject(held);
  expect(await group("crew", ["sam"])).toMatchObject(held);
  expect(
    await f.op("member.set", {
      kind: "identity",
      memberId: null,
      name: "One person",
      add: ["sam", "alice"],
    }),
  ).toMatchObject(held);
  expect(await f.op("device.revoke", { memberId: "pad" })).toMatchObject(held);
  expect(f.shares()).toHaveLength(2);
  // Another person can take the place.
  expect(await group("crew", ["sam", "alice", "bob"])).toMatchObject({ ok: true });
  expect(await f.op("member.delete", { memberId: "alice" })).toMatchObject({ ok: true });
});

scenario("Undo brings a deleted Room, Card or person back with their combined Wires", async (f) => {
  await f.turnOn();
  const changeOf = (answer: Answer) => {
    expect(answer).toMatchObject({ ok: true });
    return (answer as unknown as { data: { changeId: string } }).data.changeId;
  };
  const undo = (changeId: string) => f.op("change.undo", { changeId });
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  putRoom(f.sql, { id: "yard", name: "Yard", parentRoomId: null });
  putCard(f.sql, card("shed", { roomId: "yard" }));
  const wires = [
    // Only combined approvals can enforce this one. The ordinary rules enforce the other two.
    combined(["owner", "sam"]),
    combined(["owner"], { id: "card", targetKind: "card", targetId: "shed", ops: ["card.read"] }),
    combined(["owner"], { id: "person", targetId: "yard", who: "alice", endsAt: Date.now() + 3_600_000 }),
  ];
  putMember(f.sql, {
    kind: "leaf",
    id: "alice",
    verifier: "person",
    externalId: "alice@example.com",
    body: { name: "Alice" },
  });
  f.share(...wires);
  const before = f.shares();
  for (const [name, input] of [
    ["room.delete", { roomId: "garden" }],
    ["card.delete", { cardId: "shed" }],
    ["member.delete", { memberId: "alice" }],
  ] as const) {
    const changeId = changeOf(await f.op(name, input));
    expect(f.shares()).toHaveLength(2);
    const detail = await (
      await f.fetchAs("owner", `/api/changes/${changeId}`)
    ).json<{ undoBlockedReason: string | null; entries: { table: string; before: object }[] }>();
    expect(detail.undoBlockedReason).toBeNull();
    expect(detail.entries.find(({ table }) => table === "wires")?.before).toHaveProperty("requirements");
    changeOf(await undo(changeId));
    expect(f.shares()).toEqual(before);
  }

  // A Wire whose approver left cannot come back.
  const changeId = changeOf(await f.op("room.delete", { roomId: "garden" }));
  f.share({ id: "card", delete: true }, { id: "person", delete: true });
  expect(await f.op("member.delete", { memberId: "sam" })).toMatchObject({ ok: true });
  expect(await undo(changeId)).toMatchObject({
    ok: false,
    error: { message: expect.stringMatching(/approver sam of Wire all is gone/) },
  });
});

scenario("Undo never leaves a combined Wire that nobody can approve", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  putMember(f.sql, {
    kind: "leaf",
    id: "alice",
    verifier: "person",
    externalId: "alice@example.com",
    body: {},
  });
  putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } });
  addMemberEdge(f.sql, "crew", "sam");
  const run = async (name: string, input: object) => {
    const answer = await f.op(name, input);
    expect(answer).toMatchObject({ ok: true });
    return (answer as unknown as { data: { changeId: string } }).data.changeId;
  };
  const crew = (...memberIds: string[]) =>
    run("member.set", { kind: "set", memberId: "crew", ...exactly(f.sql, "crew", memberIds) });
  const undo = (changeId: string) => f.op("change.undo", { changeId });
  const held = { ok: false, error: { code: "invalid", message: expect.stringMatching(/every approval/) } };

  // The Wire came after the group grew.
  const grown = await crew("sam", "alice");
  f.share(combined(["sam", "crew"]));
  expect(await undo(grown)).toMatchObject(held);
  expect(f.shares()).toHaveLength(1);

  // The group shrank while the Wire was gone.
  const deleted = await run("room.delete", { roomId: "garden" });
  await crew("sam");
  expect(await undo(deleted)).toMatchObject(held);
  expect(f.shares()).toHaveLength(0);
  await crew("sam", "alice");
  expect(await undo(deleted)).toMatchObject({ ok: true });
  expect(f.shares()).toHaveLength(1);
});

scenario("an approver's passkey counts for ten minutes on a combined Wire", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  const wire = { targetId: "garden", who: "sam", level: "control" as const };
  putWire(f.sql, {
    ...admin,
    id: "bot",
    targetId: "garden",
    who: "bot",
    asks: "sam" as MemberId,
  });
  const call = (name: string) =>
    f.op("room.create", { name, parentRoomId: "garden" }, { person: "bot", passkey: false });
  const approvedAfter = async (name: string, wait: number) => {
    expect(await f.op("ask.answer", approve(await call(name)), { person: "sam" })).toMatchObject({
      ok: true,
    });
    f.advance(wait);
    return call(name);
  };
  f.share(combined([], { ...wire, id: "sam" }, true));
  expect(await approvedAfter("Pond", 9 * MINUTE)).toMatchObject({ ok: true });
  // The old answer runs nothing, and the bot asks again.
  expect(await approvedAfter("Shed", 11 * MINUTE)).toMatchObject({ ok: false, askId: expect.any(String) });

  // An older Wire that needs a passkey counts for ten minutes as well.
  f.share({ id: "sam", delete: true });
  putWire(f.sql, { ...admin, ...wire, id: "sam", needsPasskey: true });
  expect(await approvedAfter("Path", 9 * MINUTE)).toMatchObject({ ok: true });
  expect(await approvedAfter("Hut", 11 * MINUTE)).toMatchObject({ ok: false, askId: expect.any(String) });
});

scenario("a command runs with a passkey login", async (f) => {
  await f.turnOn();
  putCard(f.sql, place("place-a"));
  vi.spyOn(ConnectBridge.prototype, "connected").mockReturnValue(true);
  const done = { code: 0, signal: null, stdout: "ok", stderr: "", truncated: false };
  const sent = vi
    .spyOn(ConnectBridge.prototype as unknown as { request(): Promise<unknown> }, "request")
    .mockResolvedValue(done);
  const share = { ...admin, targetKind: "card", targetId: "place-a" } as const;
  const run = (more: object, who: object) =>
    f.op("exec.run", { cardId: "place-a", argv: ["ls"], ...more }, who);

  putWire(f.sql, { ...share, id: "sam", who: "sam", needsPasskey: true });
  expect(await run({ wait: true }, { person: "sam" })).toMatchObject({ ok: true, data: { kind: "done" } });
  expect(sent).toHaveBeenCalledTimes(1);
});

scenario("an unchecked Pause never eases a lockdown that came first", async (f) => {
  await f.turnOn();
  expect(await f.op("pause.set", { paused: true, lockdown: true })).toMatchObject({ ok: true });
  const caller = {
    memberId: "owner" as MemberId,
    passkey: true,
    preview: false,
    ask: { intent: null, requestedDuration: "once" as const, labels: null, noAsk: false },
    plugin: null,
  };
  const ease = (rest: object) => f.map.op({ ...caller, ...rest }, "pause.set", { paused: true });
  expect((await ease({ passkeyUnchecked: true })).result).toMatchObject({
    ok: false,
    error: { code: "refused" },
  });
  expect((await ease({})).result).toMatchObject({ ok: true });
});

scenario("the recipient is no approver among several, and an ended Wire holds nobody", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  for (const id of ["alice", "bob"])
    putMember(f.sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } });
  for (const id of ["alice", "bob"]) addMemberEdge(f.sql, "crew", id);
  const shrink = (...memberIds: string[]) =>
    f.op("member.set", { kind: "set", memberId: "crew", ...exactly(f.sql, "crew", memberIds) });
  f.share(combined(["sam", "crew"], { who: "alice", endsAt: Date.now() + 60 * MINUTE }, false, false));
  // Alice cannot approve her own request.
  expect(await shrink("alice")).toMatchObject({ ok: false, error: { code: "invalid" } });
  const deleted = (await f.op("room.delete", { roomId: "garden" })) as unknown as {
    data: { changeId: string };
  };
  expect(await shrink()).toMatchObject({ ok: true });
  const undo = () => f.op("change.undo", { changeId: deleted.data.changeId });
  expect(await undo()).toMatchObject({ ok: false, error: { code: "invalid" } });
  f.advance(61 * MINUTE);
  expect(await undo()).toMatchObject({ ok: true });
});

scenario("a recipient always leaves a group, also the last one", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  for (const id of ["alice", "bob"])
    putMember(f.sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } });
  for (const id of ["alice", "bob"]) addMemberEdge(f.sql, "crew", id);
  putMember(f.sql, { kind: "set", id: "leads", body: { name: "Leads" } });
  addMemberEdge(f.sql, "leads", "sam");
  putMember(f.sql, { kind: "set", id: "agents", body: { name: "Agents" } });
  addMemberEdge(f.sql, "agents", "bot");
  f.share(
    combined(["leads", "alice"], { who: "crew" }, false, false),
    combined(["sam", "owner"], { id: "two", who: "agents" }),
  );
  const crew = (...memberIds: string[]) =>
    f.op("member.set", { kind: "set", memberId: "crew", ...exactly(f.sql, "crew", memberIds) });
  // Alice never could approve her own request, so losing Bob takes nothing from her.
  expect(await crew("alice")).toMatchObject({ ok: true });
  expect(await crew()).toMatchObject({ ok: true });
  expect(await f.op("device.revoke", { memberId: "bot" })).toMatchObject({ ok: true });
  // The approvers stay protected while nobody receives the share, or only one of them does.
  expect(await f.op("member.delete", { memberId: "alice" })).toMatchObject({ ok: false });
  expect(await crew("alice")).toMatchObject({ ok: true });
  const leads = (...memberIds: string[]) =>
    f.op("member.set", { kind: "set", memberId: "leads", ...exactly(f.sql, "leads", memberIds) });
  expect(await leads()).toMatchObject({ ok: false, error: { code: "invalid" } });
  expect(f.shares()).toHaveLength(2);
  // Undo brings the Room back as it was, also while only an approver receives the share.
  const deleted = (await f.op("room.delete", { roomId: "garden" })) as unknown as {
    data: { changeId: string };
  };
  expect(await f.op("change.undo", { changeId: deleted.data.changeId })).toMatchObject({ ok: true });
  expect(f.shares()).toHaveLength(2);
});

scenario("the approvers stay protected whoever receives the share, and Undo needs only them", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  for (const id of ["alice", "bob"])
    putMember(f.sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  for (const id of ["crew", "leads"]) putMember(f.sql, { kind: "set", id, body: { name: id } });
  addMemberEdge(f.sql, "crew", "bob");
  addMemberEdge(f.sql, "leads", "sam");
  f.share(combined(["leads", "alice"], { who: "crew" }));
  const set = (memberId: string, ...memberIds: string[]) =>
    f.op("member.set", { kind: "set", memberId, ...exactly(f.sql, memberId, memberIds) });
  const refused = { ok: false, error: { code: "invalid", message: expect.stringMatching(/every approval/) } };

  // Nobody, an outsider, one approver, the other one, everybody.
  const recipients = [[], ["bob"], ["alice"], ["sam"], ["alice", "sam"], ["alice", "bob", "sam"]];
  for (const who of recipients) {
    expect(await set("crew", ...who)).toMatchObject({ ok: true });
    expect(await set("leads")).toMatchObject(refused);
    // Alice alone cannot give both approvals.
    expect(await set("leads", "alice")).toMatchObject(refused);
    expect(await f.op("member.delete", { memberId: "sam" })).toMatchObject(refused);
    expect(await f.op("member.delete", { memberId: "alice" })).toMatchObject({ ok: false });
  }

  for (const who of recipients) {
    expect(await set("crew", "bob")).toMatchObject({ ok: true });
    const deleted = (await f.op("room.delete", { roomId: "garden" })) as unknown as {
      data: { changeId: string };
    };
    const undo = () => f.op("change.undo", { changeId: deleted.data.changeId });
    expect(await set("crew", ...who)).toMatchObject({ ok: true });
    for (const approvers of [[], ["alice"]]) {
      expect(await set("leads", ...approvers)).toMatchObject({ ok: true });
      expect(await undo()).toMatchObject(refused);
      expect(f.shares()).toHaveLength(0);
    }
    expect(await set("leads", "sam")).toMatchObject({ ok: true });
    expect(await undo()).toMatchObject({ ok: true });
    expect(f.shares()).toHaveLength(1);
  }
});

scenario("Undo brings back the last recipient, also one that never got every approval", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  for (const id of ["alice", "bob"])
    putMember(f.sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  // The bot belongs to Alice, so she cannot approve its requests.
  putMember(f.sql, { kind: "identity", id: "alice-all", body: { name: "Alice" } });
  putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } });
  for (const id of ["alice", "bot"]) addMemberEdge(f.sql, "alice-all", id);
  for (const id of ["bot", "bob"]) addMemberEdge(f.sql, "crew", id);
  f.share(combined(["sam", "alice"], { who: "crew" }));
  expect(await f.op("member.set", { kind: "set", memberId: "crew", remove: ["bob"] })).toMatchObject({
    ok: true,
  });
  const revoked = (await f.op("device.revoke", { memberId: "bot" })) as unknown as {
    ok: boolean;
    data: { changeId: string };
  };
  expect(revoked).toMatchObject({ ok: true });
  expect(await f.op("change.undo", { changeId: revoked.data.changeId })).toMatchObject({ ok: true });
  expect(f.shares()).toHaveLength(1);
});

scenario("a first deploy asks again once the passkey of its approver is old", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  putWire(f.sql, { ...admin, id: "bot", targetId: "garden", who: "bot", asks: "sam" as MemberId });
  f.share(combined([], { id: "sam", who: "sam", level: "control" }, true));
  const deploy = () =>
    f.op(
      "deploy.ensure_card",
      {
        cardId: "app-x",
        key: "app",
        driver: "site",
        hostnames: [],
        suggest: { room: "Garden", wires: [{ who: { kind: "everyone" }, level: "view" }] },
      },
      { person: "bot", passkey: false },
    );
  const first = approve(await deploy());
  expect(await f.op("ask.answer", first, { person: "sam" })).toMatchObject({ ok: true });
  f.advance(11 * MINUTE);
  expect((await deploy()).ok).toBe(false);
  const again = await deploy();
  expect(again, JSON.stringify(again)).toMatchObject({ ok: false, askId: expect.any(String) });
  expect(approve(again).askId).not.toBe(first.askId);
  expect(await f.op("ask.answer", approve(again), { person: "sam" })).toMatchObject({ ok: true });
  expect(await deploy()).toMatchObject({ ok: true, data: { created: true } });
});

scenario(
  "a release that runs on an approval stays usable, and an unused approval names its age",
  async (f) => {
    await f.turnOn();
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    putWire(f.sql, { ...admin, id: "bot", targetId: "garden", who: "bot", asks: "sam" as MemberId });
    f.share(combined([], { id: "sam", who: "sam", level: "control" }, true));
    putCard(
      f.sql,
      card("page", {
        roomId: "garden",
        capabilities: { workload: { driver: "site", appKey: "app", hostnames: [] } },
      }),
    );
    const as = { person: "bot", passkey: false };
    const file = { path: "index.html", contentType: "text/html", sha256: "0".repeat(64) };
    const manifest = { key: "app", move: false, hostnames: [], files: [file] };
    const start = (requestId: string) => f.op("release.deploy", { cardId: "page", requestId, manifest }, as);
    const states = async (requestId: string) =>
      (
        (await f.op("release.inspect", { requestId }, as)) as unknown as { data: { state: string }[] }
      ).data.map(({ state }) => state);
    const next = async (askId: string) =>
      ((await f.op("ask.read", { askId }, as)) as unknown as { data: { nextAction: object } }).data
        .nextAction;
    const staged = approve(await start("staged"));
    expect(await f.op("ask.answer", staged, { person: "sam" })).toMatchObject({ ok: true });
    expect(await start("staged")).toMatchObject({ ok: true });
    const unused = approve(await start("unused"));
    expect(await f.op("ask.answer", unused, { person: "sam" })).toMatchObject({ ok: true });
    expect(await next(unused.askId)).toMatchObject({ kind: "retryExact" });
    f.advance(11 * MINUTE);
    expect(await states("staged")).toEqual(["staging"]);
    expect(await next(unused.askId)).toEqual({ kind: "resubmit", reason: "changed" });
    // Retrying makes a new Ask instead of running on the old approval.
    expect(approve(await start("unused")).askId).not.toBe(unused.askId);
  },
);

it("an approved page brings its first files, also once the approver's login is old, and its next version asks", () =>
  runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (object, state) => {
    const f = await fixture(object, state);
    await f.turnOn();
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    putWire(f.sql, { ...admin, id: "bot", targetId: "garden", who: "bot", asks: "sam" as MemberId });
    // The share of the approver needs a recent passkey login.
    f.share(combined([], { id: "sam", who: "sam", level: "control" }, true));
    const as = { person: "bot", passkey: false };
    const files = [{ path: "index.html", contentType: "text/html", sha256: "0".repeat(64) }];
    const page = async (name: string) => {
      const requestId = crypto.randomUUID();
      const siteDrop: SiteDrop = { requestId, source: "folder", hostname: null, files };
      const create = () =>
        f.op(
          "card.create",
          {
            name,
            roomId: "garden",
            placeId: null,
            capabilities: { workload: { driver: "site", hostname: null, name } },
            siteDrop,
          },
          as,
        );
      const answer = approve(await create());
      expect(await f.op("ask.answer", answer, { person: "sam" })).toMatchObject({ ok: true });
      const { cardId } = ((await create()) as unknown as { data: { cardId: string } }).data;
      return { cardId, requestId, manifest: dropManifest(siteDrop) };
    };
    const start = (input: object) => f.op("release.deploy", input, as);
    const states = async (requestId: string) =>
      (
        (await f.op("release.inspect", { requestId }, as)) as unknown as { data: { state: string }[] }
      ).data.map(({ state }) => state);
    const staged = await page("staged");
    expect(await start(staged)).toMatchObject({ ok: true, data: { state: "staging" } });
    const waiting = await page("waiting");
    const lost = await page("lost");
    f.advance(11 * MINUTE);
    // A release that already runs on its approval goes on.
    expect(await states(staged.requestId)).toEqual(["staging"]);
    expect(await start(staged)).toMatchObject({ ok: true, data: { state: "staging" } });
    const later = { ...staged, requestId: crypto.randomUUID() };
    // The approver said yes to exactly these files, with the page.
    expect(await start(waiting)).toMatchObject({ ok: true, data: { state: "staging" } });
    expect(await start(later)).toMatchObject({ ok: false, askId: expect.any(String) });
    // The approver still has to hold the share.
    f.share(combined([], { id: "sam", who: "sam", level: "view" }, true));
    expect(await start(lost)).not.toMatchObject({ ok: true });
  }));

scenario("with two approvals, a deploy to a Site and a new page ask", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  putCard(
    f.sql,
    card("page", {
      roomId: "garden",
      capabilities: { workload: { driver: "site", appKey: "app", hostnames: [] } },
    }),
  );
  putWire(f.sql, { ...admin, id: "sam", targetId: "garden", who: "sam" as MemberId });
  const as = { person: "bot", passkey: false };
  const files = [{ path: "index.html", contentType: "text/html", sha256: "0".repeat(64) }];
  const manifest = { key: "app", move: false, hostnames: [], files };
  const release = (requestId: string) => f.op("release.deploy", { cardId: "page", requestId, manifest }, as);
  const siteDrop: SiteDrop = { requestId: crypto.randomUUID(), source: "folder", hostname: null, files };
  const capabilities = { workload: { driver: "site", hostname: null, name: "New" } };
  const page = { name: "New", roomId: "garden", placeId: null, capabilities, siteDrop };
  f.share(combined(["owner", "sam"], { level: "control" }));
  expect(await f.op("card.create", page, as)).toMatchObject({
    ok: false,
    identityRequest: true,
    askId: expect.any(String),
  });
  expect(await release("two")).toMatchObject({
    ok: false,
    identityRequest: true,
    askId: expect.any(String),
  });
  expect(f.sql.exec("SELECT id FROM asks").toArray()).toEqual([]);
  expect(await f.op("room.rename", { roomId: "garden", name: "Orchard" }, as)).toMatchObject({
    ok: false,
    askId: expect.any(String),
  });

  f.share(combined(["owner"], { level: "control" }));
  expect(await release("one")).toMatchObject({ ok: false, askId: expect.any(String) });
});

scenario("a deploy keeps its own refusal, whatever share its caller holds", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  putCard(f.sql, card("page", { roomId: "garden", placeId: "place-edge" }));
  const input = { cardId: "page", existingPlace: "gone", key: "app", driver: "site", hostnames: [] };
  const deploy = () => f.op("deploy.ensure_card", input, { person: "sam", passkey: false });
  const refused = (message: string) => ({ ok: false, error: { code: "refused", message } });
  const own = "The selected workload or its machine changed. Check the Card before retrying.";
  expect(await deploy()).toEqual(refused(own));

  f.share(combined(["owner", "bot"], { level: "control", who: "sam" }));
  expect(await deploy()).toEqual(refused(own));
  // Neither a passkey nor these approvals would change the answer to a caller who reaches the Card another way.
  for (const needsPasskey of [true, false]) {
    putWire(f.sql, { ...admin, id: "other", targetId: "garden", who: "sam" as MemberId, needsPasskey });
    expect(await deploy()).toEqual(refused(own));
  }
});

const direct = (targetId: string) =>
  combined(["owner", "sam"], { id: targetId, targetKind: "card", targetId });

scenario("a card that moves to Private loses its combined Wires, and Undo brings them back", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  putCard(f.sql, card("shed", { roomId: "garden" }));
  // The ordinary rules cannot enforce this Wire.
  f.share(direct("shed"));
  const before = f.shares();
  const moved = await f.op("card.move", { cardId: "shed", toRoomId: PRIVATE_ROOM_ID });
  expect(moved).toMatchObject({ ok: true });
  expect(f.shares()).toEqual([]);
  const { changeId } = (moved as unknown as { data: { changeId: string } }).data;
  expect(await f.op("change.undo", { changeId })).toMatchObject({ ok: true });
  expect(f.shares()).toEqual(before);
});

scenario("a preview goes together with its combined Wires", async (f) => {
  await f.turnOn();
  putCard(f.sql, card("app"));
  putCard(
    f.sql,
    card("app-pr-42", { links: [{ relation: "preview_of", toCardId: "app", config: { pr: 42 } }] }),
  );
  // The ordinary rules enforce the first one, and leave out the second.
  f.share(
    combined(["owner"], { id: "one", targetKind: "card", targetId: "app-pr-42" }),
    direct("app-pr-42"),
    direct("app"),
  );
  expect(await f.op("deploy.preview_remove", { cardId: "app", pr: 42 })).toMatchObject({
    ok: true,
    data: { removed: true },
  });
  expect(f.shares().map((wire) => wire.id)).toEqual(["app"]);
});

scenario("an approver reads what a change does to combined access, and approves only that", async (f) => {
  await f.turnOn();
  for (const id of ["garden", "yard"]) putRoom(f.sql, { id, name: id, parentRoomId: null });
  putRoom(f.sql, { id: "beds", name: "beds", parentRoomId: "garden" });
  putRoom(f.sql, { id: "pond", name: "pond", parentRoomId: null });
  putCard(f.sql, card("shed", { roomId: "garden" }));
  putCard(f.sql, card("path", { roomId: "yard" }));
  for (const id of ["alice", "bob"])
    putMember(f.sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } });
  addMemberEdge(f.sql, "crew", "bob");
  putWire(f.sql, { ...admin, id: "sam", who: "sam" as MemberId, asks: "owner" as MemberId });
  const share = (minutes: number) =>
    f.share(
      ...(
        [
          ["garden", "room", "garden"],
          ["pond", "room", "pond"],
          ["path", "card", "path"],
        ] as const
      ).map(([id, targetKind, targetId]) => {
        const wire = combined(["owner", "sam"], { id, who: "crew", targetKind, targetId }, true);
        const [login] = wire.requirements!.slice(-1);
        return {
          ...wire,
          requirements: [...wire.requirements!.slice(0, -1), { ...login!, maxAgeMs: minutes * MINUTE }],
        } as StoredPolicyWire;
      }),
    );
  share(10);
  const terms = "with a passkey login from the last 10 min with approval from owner and sam";
  const cases = [
    [
      "member.set",
      { kind: "set", memberId: "crew", name: "Crew", add: ["bob", "alice"] },
      `garden through Crew: view ${terms}`,
    ],
    ["member.delete", { memberId: "crew" }, `garden through Crew: view ${terms}`],
    [
      "card.move",
      { cardId: "shed", toRoomId: "yard" },
      `bob can no longer see shed (${terms.replace(" with approval", ", with approval")}) through Crew`,
    ],
    [
      "room.move",
      { roomId: "yard", toParentRoomId: "garden" },
      `bob can now see yard (${terms.replace(" with approval", ", with approval")}) through Crew`,
    ],
    [
      "card.delete",
      { cardId: "path" },
      `bob can no longer see path (${terms.replace(" with approval", ", with approval")}) through Crew`,
    ],
    [
      "room.delete",
      { roomId: "pond" },
      `bob can no longer see pond (${terms.replace(" with approval", ", with approval")}) through Crew`,
    ],
  ] as const;
  const asked = [];
  for (const [name, input, effect] of cases) {
    const answer = approve(await f.op(name, input, { person: "sam", passkey: false }));
    expect((await f.view("owner", answer.askId))!.effects, name).toContain(effect);
    asked.push(answer);
  }
  // The same access now needs another login, so no approver saw these terms.
  f.advance(1);
  share(5);
  for (const [at, answer] of asked.entries()) {
    await f.op("ask.answer", answer);
    const [name, input] = cases[at]!;
    const again = await f.op(name, input, { person: "sam", passkey: false });
    // It runs nothing on that yes, and asks again with the new terms.
    expect.soft(approve(again).askId, name).not.toBe(answer.askId);
    expect.soft((await f.view("owner", approve(again).askId))?.effects.join(), name).toContain("last 5 min");
  }
});

scenario("an approver reads how long combined access lasts, and all of what Undo gives back", async (f) => {
  await f.turnOn();
  for (const id of ["garden", "yard", "pond"]) putRoom(f.sql, { id, name: id, parentRoomId: null });
  putMember(f.sql, {
    kind: "leaf",
    id: "bob",
    verifier: "person",
    externalId: "bob@example.com",
    body: {},
  });
  putWire(f.sql, { ...admin, id: "sam", who: "sam" as MemberId, asks: "owner" as MemberId });
  const endsAt = Date.now() + 60 * MINUTE;
  f.share(
    combined(["owner", "sam"], { id: "yard", who: "bob", targetId: "yard" }),
    combined(["owner"], { id: "garden", who: "bob", endsAt }, true),
    combined(["owner", "sam"], { id: "pond", who: "bob", targetId: "pond" }),
  );
  const decisionOf = async (name: string, input: object) => {
    const { askId } = approve(await f.op(name, input, { person: "sam", passkey: false }));
    const seen = await f.view("owner", askId);
    // An Undo that gives a share back still asks one person in the old way.
    if (!seen)
      return (await (await f.fetchAs("owner", `/api/asks/${askId}`)).json<{ decision: AskDecision }>())
        .decision;
    return seen.decision as AskDecision;
  };
  // Both shares name the owner first. The one of the garden still asks for less than the one that Bob holds.
  expect(await decisionOf("room.move", { roomId: "yard", toParentRoomId: "garden" })).toMatchObject({
    access: { until: endsAt },
    undo: "history",
  });
  // The same terms on the way back give nothing new.
  expect(await decisionOf("room.move", { roomId: "yard", toParentRoomId: "pond" })).toMatchObject({
    access: "none",
  });
  const deleted = (await f.op("room.delete", { roomId: "pond" })) as unknown as {
    data: { changeId: string };
  };
  expect(await decisionOf("change.undo", { changeId: deleted.data.changeId })).toMatchObject({
    lines: expect.arrayContaining([
      line.change("bob gains view on the Room pond and all in it, after a yes."),
      line.detail("bob can see pond (with approval from owner and sam)"),
    ]),
  });
});

scenario("an old daemon stops the start, and an offline machine does not", async (f) => {
  afterMinute(f);
  putCard(f.sql, place("place-old"));
  putCard(f.sql, place("place-gone"));
  f.machines.set("place-old", false);
  expect(codes(await f.status())).toEqual(["old-machines"]);
  expect(await f.start()).toBe("off");
  expect(moveWaits(f.sql, Date.now())?.text).toMatch(/place-old/);
  expect(getMeta(f.sql, PROJECTION_DRAIN_KEY)).toBeNull();
  f.machines.set("place-old", null);
  expect(codes(await f.status())).toEqual([]);
  expect(await f.start()).toBe("starting");
});

scenario("an offline machine that may be old is named in the status, and only until the start", async (f) => {
  afterMinute(f);
  expect((await f.status()).startNotes).toEqual([]);
  putCard(f.sql, place("place-gone"));
  putCard(f.sql, place("place-known"));
  putMeta(f.sql, LAST_REPORTS_KEY, JSON.stringify({ "place-known": { at: Date.now(), version: "abc" } }));
  const { startNotes } = await f.status();
  expect(startNotes).toEqual([
    expect.stringMatching(/current daemon: place-gone\. .*until it connects again/),
  ]);
  expect(await f.start()).toBe("starting");
  expect((await f.status()).startNotes).toEqual([]);
});

scenario("the name of a machine never reads like a sentence of kitshn", async (f) => {
  const name = "box. Every machine is current";
  putCard(f.sql, { ...place("place-box"), name } as never);
  expect((await f.status()).startNotes[0]).toContain(`daemon: "${name}". One with`);
  f.machines.set("place-box", false);
  expect((await f.status()).blockers[0]!.message).toBe(`Update these machines first: "${name}".`);
});

scenario("the wait covers the leases that were sent while Cloudflare answered", async (f) => {
  f.live.onRead = () => {
    f.live.onRead = () => {};
    f.advance(30_000);
  };
  await f.map.alarm();
  expect((await f.status()).readyAt! - Date.now()).toBeGreaterThan(DRAIN_MS - 5000);
});

scenario(
  "a machine that drops or returns with an older daemon during the wait does not hold it up",
  async (f) => {
    putCard(f.sql, place("place-a"));
    putCard(f.sql, place("place-b"));
    f.machines.set("place-a", true);
    f.machines.set("place-b", true);
    expect(await f.start()).toBe("starting");
    f.machines.set("place-a", null);
    f.machines.set("place-b", false);
    f.advance(DRAIN_MS);
    await f.map.alarm();
    expect((await f.status()).state).toBe("on");
    expect(machineProjectionMode(f.sql, "4.7.0", Date.now())).toBe("withhold");
  },
);

scenario("every map read and inbox answer says whether it is on", async (f) => {
  const says = async (path: string, init: RequestInit = {}) => {
    const response = await f.fetchAs("owner", path, init);
    return [response.status, response.headers.get("Kitshn-Identity")];
  };
  const post = (extra: Record<string, string> = {}) => ({
    method: "POST",
    body: "{}",
    headers: { origin, ...extra },
  });
  expect(await says("/api/state")).toEqual([200, "off"]);
  expect(await says("/api/identity/inbox", post())).toEqual([404, "off"]);
  await f.turnOn();
  // An older page and a new one, while the ordinary rules enforce every Wire.
  expect(await says("/api/state")).toEqual([200, "on"]);
  expect(await says("/api/state", { headers: { "Kitshn-Identity": "1" } })).toEqual([200, "on"]);
  expect(await says("/api/identity/inbox", post())).toEqual([403, "on"]);
});

describe("a yes that rests on a passkey, while Cloudflare does not answer", () => {
  /** Sam says yes with a passkey, and Cloudflare goes away once the last look at it is over. */
  const approved = async (f: Awaited<ReturnType<typeof fixture>>, approvers: string[]) => {
    await f.turnOn();
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    putWire(f.sql, { ...admin, id: "sams", targetId: "garden", who: "sam" as MemberId, needsPasskey: true });
    f.share(combined(approvers, { level: "control" }));
    const call = () =>
      f.op("room.rename", { roomId: "garden", name: "Orchard" }, { person: "bot", passkey: false });
    const asked = await call();
    const answer = approve(asked);
    expect(await f.op("ask.answer", answer, { person: "sam" })).toMatchObject({ ok: true });
    f.advance(MINUTE);
    f.live.down = true;
    const state = async () => (await f.view("sam", answer.askId))?.state;
    const back = () => {
      f.live.down = false;
      f.advance(6000);
    };
    return { call, answer, state, back, name: () => getRoom(f.sql, "garden")!.name };
  };
  scenario("it waits, runs nothing, and goes on afterwards", async (f) => {
    const { call, state, back, name } = await approved(f, ["sam"]);
    expect(await state()).toBe("ready");
    expect(await call()).toMatchObject({ ok: false, error: { code: "offline" } });
    expect([await state(), name()]).toEqual(["ready", "Garden"]);
    back();
    expect(await call()).toMatchObject({ ok: true });
    expect(name()).toBe("Orchard");
  });
  scenario("another approver can still say no", async (f) => {
    const { answer, state } = await approved(f, ["sam", "owner"]);
    const [row] = (await f.view("owner", answer.askId))!.rows.filter(({ nonce }) => nonce !== null);
    const response = { requestId: answer.askId, rowId: row!.id, nonce: row!.nonce, action: "deny" };
    expect((await f.identity("owner", "/api/identity/respond", { response })).status).toBe(200);
    expect(await state()).toBe("denied");
  });
  scenario("another approver can say yes once it answers", async (f) => {
    const { call, answer, state, back } = await approved(f, ["sam", "owner"]);
    expect(await state()).toBe("pending");
    const [row] = (await f.view("owner", answer.askId))!.rows.filter(({ nonce }) => nonce !== null);
    const response = { requestId: answer.askId, rowId: row!.id, nonce: row!.nonce, action: "approve" };
    const said = await (await f.identity("owner", "/api/identity/respond", { response })).text();
    expect(said).toContain("An earlier approval waits, because kitshn can't reach Cloudflare");
    expect(await state()).toBe("pending");
    back();
    expect(await f.op("ask.answer", answer, { passkey: false })).toMatchObject({ ok: true });
    expect(await call()).toMatchObject({ ok: true });
  });
  scenario("it still ends when its passkey login does", async (f) => {
    const { state, back } = await approved(f, ["sam", "owner"]);
    f.advance(10 * MINUTE);
    expect(await state()).not.toBe("pending");
    back();
    expect(await state()).not.toBe("pending");
  });
  scenario("a login that ended takes it along", async (f) => {
    const { state, name, call } = await approved(f, ["sam", "owner"]);
    f.sql.exec("DELETE FROM verification_proofs");
    expect(await state()).toBe("stale");
    await call();
    expect(name()).toBe("Garden");
  });
  for (const first of ["a read", "the last yes"])
    scenario(`a setting that Cloudflare names as changed ends it, and ${first} comes first`, async (f) => {
      const { answer, state, back, call, name } = await approved(f, ["sam", "owner"]);
      const [row] = (await f.view("owner", answer.askId))!.rows.filter(({ nonce }) => nonce !== null);
      const response = { requestId: answer.askId, rowId: row!.id, nonce: row!.nonce, action: "approve" };
      expect(await state()).toBe("pending");
      f.live.mfa = { amr_matching_enabled: true, amr_session_duration: "24h" };
      back();
      // A read waits for no look at Cloudflare, so only the next one knows. An answer waits, and does not go through.
      if (first === "a read") await vi.waitFor(async () => expect(await state()).toBe("stale"));
      else expect((await f.identity("owner", "/api/identity/respond", { response })).status).toBe(409);
      expect(await state()).toBe("stale");
      await call();
      expect(name()).toBe("Garden");
    });
});

scenario("a changed passkey policy ends the start, and an outage only delays it", async (f) => {
  expect(await f.start()).toBe("starting");
  f.advance(DRAIN_MS);
  f.live.down = true;
  await f.map.alarm();
  expect((await f.status()).state).toBe("starting");
  f.advance(COMPLETION_GRACE_MS);
  await f.map.alarm();
  expect((await f.status()).state).toBe("off");
  expect(f.history()[0]).toMatch(/^Did not turn on combined approvals\. Could not read/);

  f.live.down = false;
  expect(await f.start()).toBe("starting");
  f.live.session = "24h";
  f.advance(DRAIN_MS);
  await f.map.alarm();
  expect(await f.status()).toMatchObject({ state: "off", blockers: [{ code: "passkey-policy" }] });
  expect(identityEnabled(f.sql)).toBe(false);
  expect(getMeta(f.sql, PROJECTION_DRAIN_KEY)).toBeNull();
});

scenario("a restart between the storage step and the switch finishes the start", async (f) => {
  expect(await f.start()).toBe("starting");
  const starting = getMeta(f.sql, IDENTITY_SWITCH_KEY)!;
  f.advance(DRAIN_MS);
  await f.map.alarm();
  putMeta(f.sql, IDENTITY_SWITCH_KEY, starting);
  expect(await f.map.identityUiEnabled()).toBe(false);
  await f.map.alarm();
  expect((await f.status()).state).toBe("on");
  // An unreadable row runs nothing, and kitshn starts again.
  putMeta(f.sql, IDENTITY_SWITCH_KEY, '{"state":"later"}');
  expect(await f.map.identityUiEnabled()).toBe(false);
  expect(await f.start()).toBe("on");
});

// `access/guest`: sharing with an address stays with the ordinary graph, so the switch neither changes it nor opens a
// way around a combined Wire.
scenario("shares with a new person the same way, and never on combined control", async (f) => {
  putRoom(f.sql, { id: "garden", parentRoomId: null, name: "Garden" });
  putCard(f.sql, card("menu", { roomId: "garden" }));
  const share = (name: string) => ({
    targetKind: "card",
    targetId: "menu",
    who: [{ create: { verifier: "person", externalId: `${name}@example.com` } }],
    level: "view",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  });
  const dana = () => leafIdOf(f.sql, "person", "dana@example.com");
  expect(await f.op("wire.share", share("dana"), { passkey: false })).toMatchObject({ ok: true });
  const before = dana()!;
  await f.op("member.delete", { memberId: before });
  await f.turnOn();

  // The bot controls everything, but only with two approvals on each use. One approval must not be enough for a share.
  const bot = () => f.op("wire.share", share("dana"), { person: "bot", passkey: false });
  const all = { id: "bot-all", targetId: KITSHN_ROOM_ID, level: "control" } as const;
  f.share(combined(["owner", "sam"], all));
  expect(await bot()).toMatchObject({ ok: false, error: { code: "refused" } });
  // With one approver it is an ordinary Wire that asks.
  f.share(combined(["owner"], all));
  expect(await bot()).toMatchObject({ ok: false, askId: expect.any(String) });
  expect(dana()).toBeNull();

  const shared = await f.op("wire.share", share("dana"), { passkey: false });
  expect(shared).toMatchObject({ ok: true });
  const guest = dana()!;
  // A combined Wire is a share too: the guest stays for it and leaves with it.
  f.share(combined(["owner"], { id: "dana-garden", who: guest }));
  const [wire] = identitySnapshot(f.sql).wires.filter((each) => each.targetId === "menu");
  f.share({ id: wire!.id, delete: true });
  expect(dana()).toBe(guest);
  // The Room takes the last share and the guest with it, and Undo brings all three back.
  const gone = (await f.op("card.delete", { cardId: "menu" })) as unknown as { ok: boolean };
  expect(gone.ok).toBe(true);
  expect(dana()).toBe(guest);
  const deleted = (await f.op("room.delete", { roomId: "garden" })) as unknown as {
    data: { changeId: string };
  };
  expect(dana()).toBeNull();
  expect(await f.op("change.undo", { changeId: deleted.data.changeId })).toMatchObject({ ok: true });
  expect(dana()).toBe(guest);
  f.share({ id: "dana-garden", delete: true });
  expect(dana()).toBeNull();
});

for (const on of [true, false])
  scenario(
    `the ordinary rule keeps a person from their own request, combined approvals ${on ? "on" : "off"}`,
    async (f) => {
      const { sql } = f;
      await f.turnOn();
      putMember(sql, {
        kind: "leaf",
        id: "sam-work",
        verifier: "person",
        externalId: "sam-work@example.com",
        body: {},
      });
      putMember(sql, { kind: "identity", id: "Sam", body: {} });
      for (const id of ["sam", "sam-work"]) addMemberEdge(sql, "Sam", id);
      putMember(sql, { kind: "set", id: "team", body: {} });
      for (const id of ["Sam", "owner"]) addMemberEdge(sql, "team", id);
      putRoom(sql, { id: "garden", name: "Garden", parentRoomId: null });
      const full = {
        targetKind: "room",
        targetId: "garden",
        level: "control",
        ops: null,
        endsAt: null,
      } as const;
      putWire(sql, { ...full, id: "direct", who: "sam-work", asks: null, needsPasskey: false });
      const asking = (self: boolean) =>
        f.share({
          ...full,
          id: "asks",
          who: "sam",
          requirements: [{ kind: "approval", memberId: "team" as MemberId, self }],
        });
      asking(false);
      const rename = (name: string) =>
        f.op("room.rename", { roomId: "garden", name }, { person: "sam", passkey: false });
      const ask = async (name: string) => approve(await rename(name));
      const first = await ask("Orchard");
      expect(await f.op("ask.answer", first, { person: "sam-work" })).toMatchObject({ ok: false });
      expect(getRoom(sql, "garden")?.name).toBe("Garden");
      expect(await f.op("ask.answer", first)).toMatchObject({ ok: true });
      expect(await rename("Orchard")).toMatchObject({ ok: true });
      expect(getRoom(sql, "garden")?.name).toBe("Orchard");
      asking(true);
      expect(await f.op("ask.answer", await ask("Meadow"), { person: "sam-work" })).toMatchObject({
        ok: true,
      });
      expect(await rename("Meadow")).toMatchObject({ ok: true });
      expect(getRoom(sql, "garden")?.name).toBe("Meadow");
    },
  );

scenario("nobody leaves a group while a share would then need its own asker", async (f) => {
  const { sql } = f;
  await f.turnOn();
  putMember(sql, { kind: "set", id: "team", body: { name: "Team" } });
  for (const id of ["sam", "owner"]) addMemberEdge(sql, "team", id);
  putRoom(sql, { id: "garden", name: "Garden", parentRoomId: null });
  const shrink = () => f.op("member.set", { kind: "set", memberId: "team", remove: ["owner"] });
  const asks = (self: boolean) => f.share(combined(["team"], { who: "sam" }, false, self));
  asks(false);
  expect(await shrink()).toMatchObject({ ok: false, error: { code: "invalid" } });
  asks(true);
  expect(await shrink()).toMatchObject({ ok: true });
});

/** What the call answers within `ms`, or "hangs". */
const within = <T>(ms: number, answer: Promise<T>) =>
  Promise.race([answer, new Promise<"hangs">((resolve) => setTimeout(() => resolve("hangs"), ms))]);

for (const input of [{ paused: true }, { paused: true, lockdown: true }])
  scenario(`an owner alone pauses at once while Cloudflare hangs ${JSON.stringify(input)}`, async (f) => {
    await f.turnOn();
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    // Any share with several approvals, of somebody else.
    f.share(combined(["owner", "sam"], { who: "bot" }));
    f.advance(MINUTE);
    f.live.hangs = true;
    expect(await within(3000, f.op("pause.set", input))).toMatchObject({ ok: true });
  });
scenario("a Pause of an owner alone reads nothing from Cloudflare first", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  f.share(combined(["owner", "sam"], { who: "bot" }));
  f.advance(MINUTE);
  const reads: string[] = [];
  f.live.onRead = () => void reads.push(pauseModeOf(f.sql));
  const caller = {
    memberId: "owner" as MemberId,
    passkey: false,
    preview: false,
    ask: { intent: null, requestedDuration: "once" as const, labels: null, noAsk: false },
    plugin: null,
  };
  // As MCP calls it.
  expect((await f.map.op(caller, "pause.set", { paused: true })).result).toMatchObject({ ok: true });
  expect(reads.filter((mode) => mode === "off")).toEqual([]);
});
scenario("an owner whose share needs a passkey is sent to it to resume", async (f) => {
  putWire(f.sql, { ...admin, needsPasskey: true });
  await f.turnOn();
  const plain = (input: object) => f.op("pause.set", input, { passkey: false });
  expect(await plain({ paused: true })).toMatchObject({ ok: false, error: { code: "passkey" } });
  expect(await f.op("pause.set", { paused: true })).toMatchObject({ ok: true });
  expect(await plain({ paused: false })).toMatchObject({ ok: false, error: { code: "passkey" } });
  expect(await f.op("pause.set", { paused: false })).toMatchObject({ ok: true });
});
scenario("an old passkey login pauses, and neither eases nor resumes", async (f) => {
  putWire(f.sql, { ...admin, needsPasskey: true });
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  f.share(combined(["owner", "sam"], { who: "bot" }));
  const old = { age: 11 * 60 };
  expect(await f.op("pause.set", { paused: true, lockdown: true }, old)).toMatchObject({ ok: true });
  for (const input of [{ paused: true }, { paused: false }])
    expect(await f.op("pause.set", input, old)).toMatchObject({ ok: false, error: { code: "passkey" } });
  expect(pauseModeOf(f.sql)).toBe("lockdown");
});
scenario("nobody alone waits while Cloudflare hangs, also not to hear of the passkey", async (f) => {
  putWire(f.sql, { ...admin, needsPasskey: true });
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  f.share(combined(["owner", "sam"], { who: "bot" }));
  f.advance(MINUTE);
  f.live.hangs = true;
  const plain = (input: object) => within(2000, f.op("pause.set", input, { passkey: false }));
  expect(await plain({ paused: true })).toMatchObject({ error: { code: "passkey" } });
  expect(await within(2000, f.op("pause.set", { paused: true }))).toMatchObject({ ok: true });
  expect(await plain({ paused: false })).toMatchObject({ error: { code: "passkey" } });
  // It resumes with an ordinary share of its own.
  putWire(f.sql, admin);
  f.map.publish([{ event: { type: "graph.changed", changeId: null }, to: "all" }]);
  expect(await plain({ paused: false })).toMatchObject({ ok: true });
});

/** As the command line calls it with a login of kitshn. */
async function commandLine(f: Awaited<ReturnType<typeof fixture>>, person = "owner") {
  const send = (path: string, body: object, headers: Record<string, string> = {}) =>
    f.fetchAs(person, path, { method: "POST", body: JSON.stringify(body), headers });
  const { handle } = await (
    await send("/api/identity/capabilities", { version: 1 })
  ).json<{ handle: string }>();
  return async (input: object) =>
    (await send("/op/pause.set", input, { "Kitshn-Login": handle, "Kitshn-Identity": "1" })).json<Answer>();
}
scenario("an owner pauses and resumes from the command line while Cloudflare hangs", async (f) => {
  await f.turnOn();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  f.share(combined(["owner", "sam"], { who: "bot" }));
  const pause = await commandLine(f);
  f.advance(MINUTE);
  f.live.hangs = true;
  for (const input of [{ paused: true }, { paused: true, lockdown: true }, { paused: false }])
    expect(await within(3000, pause(input))).toMatchObject({ ok: true });
});
scenario("whoever needs a passkey verifies before a Pause, and hears where to resume", async (f) => {
  putWire(f.sql, { ...admin, needsPasskey: true });
  await f.turnOn();
  const pause = await commandLine(f);
  f.advance(MINUTE);
  expect(await pause({ paused: true })).toMatchObject({ ok: false, askId: expect.any(String) });
  expect(await f.op("pause.set", { paused: true })).toMatchObject({ ok: true });
  for (const input of [{ paused: false }, { paused: true, lockdown: true }])
    expect(await pause(input)).toEqual({
      ok: false,
      error: {
        code: "refused",
        message: "pause.set needs you in person, with your passkey. Do it in the map.",
      },
    });
  expect(pauseModeOf(f.sql)).toBe("pause");
  expect(await f.op("pause.set", { paused: false })).toMatchObject({ ok: true });
});
scenario("whoever needs a passkey gets the request to verify at once while Cloudflare hangs", async (f) => {
  putWire(f.sql, { ...admin, needsPasskey: true });
  await f.turnOn();
  const pause = await commandLine(f);
  f.advance(MINUTE);
  f.live.hangs = true;
  expect(await within(3000, pause({ paused: true }))).toMatchObject({ ok: false, askId: expect.any(String) });
  expect(await within(3000, f.op("pause.set", { paused: true }))).toMatchObject({ ok: true });
});

/** A terminal and a browser of the owner. The browser verifies what the terminal asks. */
async function devices(f: Awaited<ReturnType<typeof fixture>>) {
  const post = (path: string, body: object, headers: Record<string, string> = {}) =>
    f.fetchAs("owner", path, { method: "POST", body: JSON.stringify(body), headers });
  const { handle } = await (
    await post("/api/identity/capabilities", { version: 1 })
  ).json<{ handle: string }>();
  const opened = await post("/api/identity/capabilities", { version: 1 }, { origin });
  const browser = { origin, cookie: opened.headers.get("set-cookie")!.split(";")[0]! };
  const terminal = async (name: string, input: object) =>
    (await post("/op/" + name, input, { "Kitshn-Login": handle, "Kitshn-Identity": "1" })).json<Answer>();
  const verify = async (answer: Answer) => {
    if (answer.ok || !("askId" in answer)) throw new Error(JSON.stringify(answer));
    const { requests } = await (
      await post("/api/identity/inbox", { opened: answer.askId }, browser)
    ).json<{ requests: { id: string; rows: { id: string; nonce: string; actions: string[] }[] }[] }>();
    const row = requests
      .find(({ id }) => id === answer.askId)!
      .rows.find(({ actions }) => actions.includes("verify"))!;
    const challenge = {
      purpose: "access",
      response: { requestId: answer.askId, rowId: row.id, nonce: row.nonce, action: "verify" },
    };
    const { nonce } = await (
      await post("/api/identity/challenge", challenge, browser)
    ).json<{ nonce: string }>();
    const done = await post("/op/passkey/identity/respond", { ...challenge, nonce }, browser);
    expect(done.status, await done.text()).toBe(200);
  };
  const page = async (input: object, passkey: boolean) =>
    (await post((passkey ? "/op/passkey/" : "/op/") + "pause.set", input, browser)).json<Answer>();
  return { terminal, verify, page };
}
for (const wait of [5_000, 2 * MINUTE])
  scenario(`a verified Pause runs when the terminal sends it again after ${wait / 1000} s`, async (f) => {
    putWire(f.sql, { ...admin, needsPasskey: true });
    await f.turnOn();
    const { terminal, verify } = await devices(f);
    const asked = await terminal("pause.set", { paused: true });
    await verify(asked);
    f.advance(wait);
    expect(await terminal("pause.set", { paused: true })).toMatchObject({ ok: true });
    expect(pauseModeOf(f.sql)).toBe("pause");
  });
scenario("a verification of two minutes ago pauses at once", async (f) => {
  putWire(f.sql, { ...admin, needsPasskey: true });
  await f.turnOn();
  const { terminal, verify } = await devices(f);
  const room = { name: "Shed", parentRoomId: null };
  await verify(await terminal("room.create", room));
  expect(await terminal("room.create", room)).toMatchObject({ ok: true });
  f.advance(2 * MINUTE);
  expect(await terminal("pause.set", { paused: true })).toMatchObject({ ok: true });
});
scenario("a share that needs a passkey and one approval", async (f) => {
  putWire(f.sql, { ...admin, id: "sam", who: "sam" as MemberId });
  await f.turnOn();
  putWire(f.sql, { ...admin, needsPasskey: true, asks: "sam" as MemberId });
  const { terminal, verify } = await devices(f);
  const asked = await terminal("pause.set", { paused: true });
  if (asked.ok || !("askId" in asked)) throw new Error(JSON.stringify(asked));
  const post = (path: string, body: object, headers: Record<string, string> = {}) =>
    f.fetchAs("sam", path, { method: "POST", body: JSON.stringify(body), headers });
  const { handle } = await (
    await post("/api/identity/capabilities", { version: 1 })
  ).json<{ handle: string }>();
  const login = { "Kitshn-Login": handle };
  const { requests } = await (
    await post("/api/identity/inbox", { opened: asked.askId }, login)
  ).json<{ requests: { rows: { id: string; nonce: string; actions: string[] }[] }[] }>();
  const row = requests[0]!.rows.find(({ actions }) => actions.includes("approve"))!;
  const response = { requestId: asked.askId, rowId: row.id, nonce: row.nonce, action: "approve" };
  expect((await post("/api/identity/respond", { response }, login)).status).toBe(200);
  await terminal("pause.set", { paused: true });
  await verify(asked);
  f.advance(2 * MINUTE);
  expect(await terminal("pause.set", { paused: true })).toMatchObject({ ok: true });
});
scenario("the map resumes in a browser that signs in during the Pause", async (f) => {
  putWire(f.sql, { ...admin, needsPasskey: true });
  await f.turnOn();
  expect(await f.op("pause.set", { paused: true })).toMatchObject({ ok: true });
  f.advance(MINUTE);
  const { page } = await devices(f);
  const map = await f.fetchAs("owner", "/api/state", { headers: { "Kitshn-Identity": "1" } });
  expect(map.status).toBe(200);
  expect(await map.json()).toMatchObject({ pauseMode: "pause" });
  expect(await page({ paused: false }, false)).toMatchObject({ error: { code: "passkey" } });
  expect(await page({ paused: false }, true)).toMatchObject({ ok: true });
});
scenario("a verified Pause gives an answer while Cloudflare hangs, and the map still pauses", async (f) => {
  putWire(f.sql, { ...admin, needsPasskey: true });
  await f.turnOn();
  const { terminal, verify } = await devices(f);
  await verify(await terminal("pause.set", { paused: true }));
  f.advance(2 * MINUTE);
  f.live.hangs = true;
  // kitshn cannot count the verification now, so it names the way that needs none, and never says that it paused.
  expect(await within(8000, terminal("pause.set", { paused: true }))).toMatchObject({
    ok: false,
    error: { code: "refused", message: expect.stringMatching(/Do it in the map\.$/) },
  });
  expect(pauseModeOf(f.sql)).toBe("off");
  expect(await within(3000, f.op("pause.set", { paused: true }))).toMatchObject({ ok: true });
});
scenario("a verified Pause keeps its verification while Cloudflare does not answer", async (f) => {
  putWire(f.sql, { ...admin, needsPasskey: true });
  await f.turnOn();
  const { terminal, verify } = await devices(f);
  await verify(await terminal("pause.set", { paused: true }));
  f.advance(2 * MINUTE);
  f.live.down = true;
  expect(await terminal("pause.set", { paused: true })).toMatchObject({ ok: false });
  expect(pauseModeOf(f.sql)).toBe("off");
  f.live.down = false;
  f.advance(6000);
  expect(await terminal("pause.set", { paused: true })).toMatchObject({ ok: true });
  expect(pauseModeOf(f.sql)).toBe("pause");
});
scenario("nobody else resumes through the command line or MCP during a Pause", async (f) => {
  putWire(f.sql, { ...admin, needsPasskey: true });
  putWire(f.sql, { ...admin, id: "bot", who: "bot", needsPasskey: true });
  await f.turnOn();
  await f.op("pause.set", { paused: true });
  const { terminal } = await devices(f);
  const inMap = (name: string) => ({
    ok: false,
    error: { code: "refused", message: `${name} needs you in person, with your passkey. Do it in the map.` },
  });
  expect(await terminal("pause.set", { paused: false })).toEqual(inMap("pause.set"));
  expect(await terminal("member.delete", { memberId: "bot" })).toEqual(inMap("member.delete"));
  expect(await terminal("room.create", { name: "X", parentRoomId: null })).toMatchObject({
    error: { code: "paused" },
  });
  expect(await f.op("pause.set", { paused: false }, { passkey: false, person: "bot" })).toMatchObject({
    ok: false,
  });
  const params = { name: "pause.set", arguments: { paused: false } };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
  await (await f.fetchAs("owner", "/mcp", { method: "POST", body })).text();
  expect(pauseModeOf(f.sql)).toBe("pause");
});

// T3 Code holds such grants on real installations, for a month at a time.
scenario("an app that a person connected alone before stays connected through the start", async (f) => {
  f.machines.set("box", true);
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  putCard(f.sql, place("box"));
  putMember(f.sql, {
    id: "studio",
    kind: "leaf",
    verifier: "place",
    externalId: "box",
    body: {},
  } as never);
  const capabilities = { "external:studio": {} } as never;
  putCard(f.sql, card("home", { roomId: "garden", placeId: "box", capabilities }));
  const exposures = [{ cardId: "home", hostname: "studio.example.com", service: { kind: "port", port: 80 } }];
  putPluginKv(
    f.sql,
    DAEMON_EXPOSURES_KIND,
    "box/studio",
    new TextEncoder().encode(JSON.stringify(exposures)).buffer as ArrayBuffer,
  );
  putWire(f.sql, {
    ...admin,
    id: "sees",
    who: "sam",
    targetKind: "card",
    targetId: "home",
    level: "view",
  } as never);
  putWire(f.sql, { ...admin, id: "sam", who: "sam", targetId: "garden" } as never);
  const app = { memberId: "studio", plugin: { name: "studio", placeId: "box" } };
  const plugin = async (op: string, input: object): Promise<any> => {
    const as = {
      ...app,
      passkey: false,
      preview: false,
      ask: { intent: null, noAsk: false, labels: null },
    };
    const { result } = await f.map.op(as as never, op, input);
    if (!result.ok) throw new Error(JSON.stringify(result));
    return result.data;
  };
  const ref = { connectionId: crypto.randomUUID(), cardId: "home" };
  const mode = {
    op: "studio.mcp.full_access",
    label: "Full access",
    description: "Runs",
    level: "control",
  };
  await plugin("client.propose", {
    ...ref,
    initiatorId: "sam",
    clientName: "Orbit",
    redirectHost: "orbit.example",
    returnHost: "studio.example.com",
    returnPath: "/continue",
    modes: [mode],
  });
  const choice = { connectionId: ref.connectionId, cardIds: ["home"], op: mode.op, duration: "30d" };
  const sam = { person: "sam", passkey: false };
  const { data } = (await f.op("client.preview", choice, sam)) as { data: any };
  const sent = (await f.op("client.grant", { ...choice, review: data.review }, sam)) as any;
  expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true });
  const seen = async () => ({
    status: await plugin("client.status", ref),
    // What the machine gets, and what `client-grants` of its socket reads there.
    grants: [...clientGrants(f.sql, loadGraph(f.sql), "box" as never, Date.now()).values()].flat(),
  });
  const before = await seen();
  expect(before.status).toMatchObject({
    state: "approved",
    cardIds: ["home"],
    endsAt: expect.any(Number),
  });
  expect(before.grants).toMatchObject([{ connectionId: ref.connectionId, endsAt: before.status.endsAt }]);

  await f.turnOn();
  expect(await f.status()).toMatchObject({ state: "on" });
  expect(await seen()).toEqual(before);

  expect(await plugin("client.disconnect", ref)).toMatchObject({ ok: true });
  const after = await seen();
  expect(after.status).toMatchObject({ state: "revoked", cardIds: [], endsAt: null });
  expect(after.grants).toEqual([]);
});

describe("kitshn moves over by itself", () => {
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const copies = () => {
    vi.spyOn(Copies.prototype, "keeps", "get").mockReturnValue(true);
    return vi.spyOn(Copies.prototype, "beforeMove").mockResolvedValue();
  };
  /** The local runtime has no history. */
  const history = (f: Awaited<ReturnType<typeof fixture>>, answer: () => Promise<string>) =>
    Object.assign(f.storage, { getCurrentBookmark: answer });
  const noted = (f: Awaited<ReturnType<typeof fixture>>) =>
    JSON.parse(getMeta(f.sql, BOOKMARK_KEY) ?? "null") as { at: number; bookmark: string } | null;
  const alarm = async (f: Awaited<ReturnType<typeof fixture>>, ms = 0) => {
    f.advance(ms);
    await f.map.alarm();
  };
  const state = async (f: Awaited<ReturnType<typeof fixture>>) => (await f.status()).state;
  const waits = (f: Awaited<ReturnType<typeof fixture>>) => moveWaits(f.sql, Date.now())?.text ?? null;

  scenario("at once after the update, with a copy first, and nobody is asked", async (f) => {
    afterMinute(f);
    const kept = copies();
    f.machines.set("away", null);
    putCard(f.sql, place("away"));
    kept.mockImplementation(async () => expect(identitySwitchState(f.sql)).toBe("off"));
    await alarm(f);
    expect([await state(f), kept.mock.calls.length]).toEqual(["starting", 1]);
    await alarm(f, DRAIN_MS);
    expect(await state(f)).toBe("on");
    expect(f.history()).toEqual([
      "Turned on combined approvals and trusted devices",
      "Started turning on combined approvals and trusted devices",
    ]);
    expect(f.sql.exec("SELECT DISTINCT member FROM changes").toArray()).toEqual([{ member: "kitshn" }]);
    expect(moveDue(f.sql)).toBeNull();
  });
  scenario(
    "no copy, no move: it says so and tries again in an hour, and no more than one copy a day",
    async (f) => {
      const kept = copies().mockRejectedValueOnce(new Error("no storage"));
      await alarm(f);
      expect([await state(f), waits(f)]).toEqual([
        "off",
        "kitshn could not keep a copy of itself. Look at Settings, Copies.",
      ]);
      await alarm(f, HOUR - 1000);
      expect(kept).toHaveBeenCalledTimes(1);
      // The copy reaches the storage, and only then the passkey login is wrong.
      kept.mockImplementationOnce(async () => {
        f.live.session = "24h";
        f.advance(MINUTE);
      });
      await alarm(f, 1000);
      expect([await state(f), kept.mock.calls.length]).toEqual(["off", 2]);
      f.live.session = "10m";
      await alarm(f, HOUR);
      expect([await state(f), waits(f), kept.mock.calls.length]).toEqual(["starting", null, 2]);
    },
  );
  scenario(
    "an old machine that comes back a moment after the update still gets its own update first",
    async (f) => {
      copies();
      f.machines.set("box", null);
      putCard(f.sql, place("box"));
      await alarm(f);
      f.machines.set("box", false);
      await alarm(f, MINUTE);
      expect([await state(f), waits(f)]).toEqual([
        "off",
        expect.stringContaining("Update these machines first"),
      ]);
      f.machines.set("box", true);
      await alarm(f, HOUR);
      expect(await state(f)).toBe("starting");
    },
  );
  scenario("waits for an old machine, and names it", async (f) => {
    copies();
    f.machines.set("box", false);
    putCard(f.sql, place("box"));
    await alarm(f);
    expect([await state(f), waits(f)]).toEqual([
      "off",
      expect.stringContaining("Update these machines first"),
    ]);
    f.machines.set("box", true);
    await alarm(f, HOUR);
    expect(await state(f)).toBe("starting");
  });
  scenario("looks at a silent Cloudflare again soon, and says a word only after an hour", async (f) => {
    copies();
    f.live.down = true;
    await alarm(f);
    expect([await state(f), waits(f)]).toEqual(["off", null]);
    await alarm(f, HOUR);
    expect(waits(f)).toEqual(expect.any(String));
    f.live.down = false;
    await alarm(f, 5 * MINUTE);
    expect(await state(f)).toBe("starting");
  });
  scenario("a Pause holds it up without a word", async (f) => {
    copies();
    await f.op("pause.set", { paused: true });
    await alarm(f);
    expect([await state(f), waits(f)]).toEqual(["off", null]);
    await f.op("pause.set", { paused: false });
    await alarm(f);
    expect(await state(f)).toBe("starting");
    // The same for one that comes while kitshn waits for the machines.
    await f.op("pause.set", { paused: true });
    await alarm(f, DRAIN_MS);
    expect(await state(f)).toBe("off");
    await f.op("pause.set", { paused: false });
    await alarm(f);
    expect(await state(f)).toBe("starting");
  });
  scenario(
    "History names the shares that count again, and nothing from before an older off does",
    async (f) => {
      copies();
      putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
      putWire(f.sql, { ...admin, id: "asks", who: "sam", targetId: "garden", asks: "owner" } as never);
      await f.turnOn();
      f.share(combined(["owner", "sam"], { id: "two", level: "control" }));
      const rename = () =>
        f.op("room.rename", { roomId: "garden", name: "Yard" }, { person: "sam", passkey: false });
      const before = approve(await rename());
      expect(await f.op("ask.answer", before)).toMatchObject({ ok: true });
      // A version from before 28 Dec 2026 wrote no more than this.
      putMeta(f.sql, IDENTITY_SWITCH_KEY, '{"state":"off"}');
      putMeta(f.sql, MOVE_KEY, "null");
      await alarm(f);
      expect(await state(f)).toBe("on");
      expect(f.history()).toContain('These shares gave nothing until now, and count again: "bot in Garden"');
      expect(approve(await rename()).askId).not.toBe(before.askId);
    },
  );
  scenario("Health names each share that counts again, for four weeks", async (f) => {
    copies();
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    await f.turnOn();
    f.share(combined(["owner", "sam"], { id: "two", level: "control" }));
    putMeta(f.sql, IDENTITY_SWITCH_KEY, '{"state":"off"}');
    putMeta(f.sql, MOVE_KEY, "null");
    const named = async () =>
      (await (await f.fetchAs("owner", "/api/installation")).json<{ sharesSinceMove: string[] }>())
        .sharesSinceMove;
    expect(await named()).toEqual([]);
    await alarm(f);
    expect([await state(f), await named()]).toEqual(["on", ["two"]]);
    f.advance(27 * DAY);
    expect(await named()).toEqual(["two"]);
    f.advance(DAY);
    expect(await named()).toEqual([]);
  });
  scenario("a start that fails names no share that counts again", async (f) => {
    copies();
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    await f.turnOn();
    f.share(combined(["owner", "sam"], { id: "two", level: "control" }));
    putMeta(f.sql, IDENTITY_SWITCH_KEY, '{"state":"off"}');
    putMeta(f.sql, MOVE_KEY, "null");
    deleteMeta(f.sql, PROJECTION_DRAIN_KEY);
    const named = () => f.history().filter((line) => line.includes("count again")).length;
    await alarm(f);
    f.live.down = true;
    await alarm(f, DRAIN_MS + COMPLETION_GRACE_MS);
    expect([await state(f), f.history()[0], named()]).toEqual([
      "off",
      expect.stringMatching(/^Did not turn on/),
      0,
    ]);
    f.live.down = false;
    await alarm(f, HOUR);
    await alarm(f, DRAIN_MS);
    expect([await state(f), named()]).toEqual(["on", 1]);
  });
  scenario("only somebody who sees the whole map reads the names of shares behind Health", async (f) => {
    copies();
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    const look = { ...admin, id: "looks", who: "sam" as MemberId };
    putWire(f.sql, { ...look, ops: ["diagnostics.read"] });
    putWire(f.sql, { ...admin, asks: "bot" as MemberId });
    const read = async (who: string) => {
      const response = await f.fetchAs(who, "/api/installation");
      expect(response.status).toBe(200);
      const { approvalsWait, sharesSinceMove } = await response.json<InstallationRead>();
      return [approvalsWait === null, sharesSinceMove];
    };
    expect([await read("sam"), waits(f) === null]).toEqual([[true, []], false]);
    putWire(f.sql, admin);
    await f.turnOn();
    f.share(combined(["owner", "sam"], { id: "two", level: "control" }));
    putMeta(f.sql, IDENTITY_SWITCH_KEY, '{"state":"off"}');
    putMeta(f.sql, MOVE_KEY, "null");
    await alarm(f);
    expect([await read("owner"), await read("sam")]).toEqual([
      [true, ["two"]],
      [true, []],
    ]);
  });
  scenario("Health names the step where kitshn is stuck, whatever holds it, after an hour", async (f) => {
    const kept = copies();
    await alarm(f);
    // The alarm never gets through while it waits for the machines.
    expect([await state(f), waits(f)]).toEqual(["starting", null]);
    f.advance(HOUR - 1000);
    expect(waits(f)).toBeNull();
    f.advance(1000);
    expect(waits(f)).toContain("waits until the machines take the new rules");
    expect(moveWaits(f.sql, Date.now())?.command).toContain("install.sh");
    await alarm(f);
    expect([await state(f), waits(f)]).toEqual(["on", null]);
    void kept;
  });
  scenario("the same for a copy that never ends, and for a step that throws", async (f) => {
    const kept = copies();
    kept.mockImplementation(() => new Promise(() => {}));
    f.map.alarm().catch(() => {});
    await vi.waitFor(() => expect(kept).toHaveBeenCalled());
    f.advance(HOUR - 1000);
    expect(waits(f)).toBeNull();
    f.advance(1000);
    expect(waits(f)).toContain("keeps a copy of itself first");
  });
  // Each of them left something behind in a version that let people turn it off.
  for (const [what, left] of [
    [
      "turned it off",
      (f) => {
        migrateV3(f.storage, "activate-identity");
        putMeta(f.sql, IDENTITY_SWITCH_KEY, '{"state":"off"}');
        putMeta(f.sql, "identity-stays-off", "1");
        putMeta(f.sql, MOVE_KEY, '{"never":true}');
      },
    ],
    [
      "said not now",
      (f) => {
        putMeta(f.sql, "identity-stays-off", "1");
        putMeta(f.sql, MOVE_KEY, '{"never":true}');
      },
    ],
    ["waited for its day", (f) => putMeta(f.sql, MOVE_KEY, JSON.stringify({ due: Date.now() + 23 * HOUR }))],
  ] as [string, (f: Awaited<ReturnType<typeof fixture>>) => void][])
    scenario(`also where somebody ${what} before the update`, async (f) => {
      copies();
      left(f);
      await alarm(f);
      await alarm(f, DRAIN_MS);
      expect(await state(f)).toBe("on");
    });
  scenario(
    "what somebody approved in an older version still runs, and what nobody answered yet ends",
    async (f) => {
      putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
      putWire(f.sql, { ...admin, id: "asks", who: "sam", targetId: "garden", asks: "owner" } as never);
      const sam = (name: string, input: object) => f.op(name, input, { person: "sam", passkey: false });
      const create = () => sam("room.create", { name: "Pond", parentRoomId: "garden" });
      const rename = () => sam("room.rename", { roomId: "garden", name: "Yard" });
      olderKitshn.asks = true;
      const [yes, open] = [approve(await create()), approve(await rename())];
      olderKitshn.asks = false;
      expect(await f.op("ask.answer", yes)).toMatchObject({ ok: true });
      await f.turnOn();
      expect(await f.op("ask.answer", open)).toMatchObject({ ok: false });
      expect(await sam("ask.read", { askId: open.askId })).toMatchObject({
        data: { state: "expired", nextAction: { kind: "resubmit" } },
      });
      expect(await create()).toMatchObject({ ok: true });
      expect(approve(await rename()).askId).not.toBe(open.askId);
    },
  );
  scenario("nobody turns it off any more", async (f) => {
    await f.turnOn();
    expect(await f.op("identity.set", { enabled: false })).toMatchObject({
      ok: false,
      error: { code: "not-found", message: expect.stringContaining("by itself") },
    });
    expect(await state(f)).toBe("on");
  });
  scenario("before it, whatever needs an approval is refused, and the rest goes on", async (f) => {
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    putWire(f.sql, { ...admin, id: "asks", who: "sam", targetId: "garden", asks: "owner" } as never);
    f.live.session = "24h";
    await alarm(f);
    const rename = (person: string) =>
      f.op("room.rename", { roomId: "garden", name: person }, { person, passkey: false });
    expect(await rename("sam")).toMatchObject({
      ok: false,
      error: {
        code: "refused",
        message: expect.stringMatching(/Nobody was asked\. An owner reads under Health/),
      },
    });
    expect(await rename("owner")).toMatchObject({ ok: true });
    expect(f.sql.exec("SELECT 1 FROM asks").toArray()).toEqual([]);
    f.live.session = "10m";
    await alarm(f, HOUR);
    expect(await rename("sam")).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("Try again in two minutes") },
    });
    await alarm(f, DRAIN_MS);
    expect(await rename("sam")).toMatchObject({ ok: false, askId: expect.any(String) });
  });
  scenario("History names kitshn", async (f) => {
    copies();
    await alarm(f);
    await alarm(f, DRAIN_MS);
    const read = async (path: string) => (await f.fetchAs("owner", path)).json<any>();
    const { items } = await read("/api/history?category=all");
    const of = (list: any[], name: string) => list.map((each) => each[name]);
    const names = ["kitshn", "kitshn"];
    const changes = items.filter((each: any) => each.kind === "change");
    expect(of(changes, "actorName")).toEqual(names);
    expect(
      of(
        await Promise.all(changes.map(({ changeId }: any) => read(`/api/changes/${changeId}`))),
        "memberName",
      ),
    ).toEqual(names);
    expect(of((await read("/api/changes")).changes, "memberName")).toEqual(names);
  });
  scenario("a start that ends without success tries again in an hour", async (f) => {
    copies();
    await alarm(f);
    f.live.session = "24h";
    await alarm(f, DRAIN_MS);
    expect(await state(f)).toBe("off");
    f.live.session = "10m";
    await alarm(f, HOUR);
    expect(await state(f)).toBe("starting");
  });
  scenario(
    "a new kitshn starts at once, without a copy, and tries again in an hour if it cannot",
    async (f) => {
      const kept = copies();
      moveAtOnce(f.sql, Date.now());
      f.live.session = "24h";
      await alarm(f);
      expect([await state(f), waits(f)]).toEqual(["off", expect.any(String)]);
      f.live.session = "10m";
      await alarm(f, 60 * MINUTE);
      expect([await state(f), kept.mock.calls.length]).toEqual(["starting", 0]);
    },
  );
  for (const [what, stop, goOn] of [
    [
      "a wrong passkey login",
      async (f) => void (f.live.session = "24h"),
      async (f) => void (f.live.session = "10m"),
    ],
    [
      "a Pause",
      async (f) => void (await f.op("pause.set", { paused: true })),
      async (f) => void (await f.op("pause.set", { paused: false })),
    ],
  ] as [
    string,
    (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
    (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
  ][])
    scenario(`a kitshn that was new weeks ago keeps a copy first, after ${what}`, async (f) => {
      const kept = copies();
      moveAtOnce(f.sql, Date.now());
      await stop(f);
      await alarm(f);
      await alarm(f, 14 * DAY);
      await goOn(f);
      await alarm(f, DAY);
      expect([await state(f), kept.mock.calls.length]).toEqual(["starting", 1]);
    });
  scenario("without a storage it moves too, and notes the point right before the start", async (f) => {
    const kept = copies();
    vi.spyOn(Copies.prototype, "keeps", "get").mockReturnValue(false);
    history(f, async () => {
      expect(await state(f)).toBe("off");
      return "0000-before";
    });
    await alarm(f);
    expect([await state(f), kept.mock.calls.length, waits(f)]).toEqual(["starting", 0, null]);
    expect(noted(f)).toEqual({ at: expect.any(Number), bookmark: "0000-before" });
  });
  scenario("without the history of Cloudflare it moves as well, and notes nothing", async (f) => {
    copies();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    history(f, () => Promise.reject(new Error("internal error")));
    await alarm(f);
    expect([await state(f), noted(f)]).toEqual(["starting", null]);
  });
});

describe("around the move", () => {
  type F = Awaited<ReturnType<typeof fixture>>;
  const DAY = 24 * 60 * MINUTE;
  const step = async (f: F, ms = 0) => {
    f.advance(ms);
    await f.map.alarm();
  };
  const moves = async (f: F) => {
    await step(f);
    await step(f, DRAIN_MS);
    expect(identitySwitchState(f.sql)).toBe("on");
  };
  const line = async (f: F, who: string) =>
    (
      await (
        await f.fetchAs(who, "/api/state", { headers: { "Kitshn-Identity": "1" } })
      ).json<{ changedOver?: number }>()
    ).changedOver;
  scenario("the map tells everybody who was here before, for four weeks, and nobody else", async (f) => {
    putWire(f.sql, { ...admin, id: "sam", who: "sam" as MemberId, level: "view" });
    await moves(f);
    expect([await line(f, "owner"), await line(f, "sam")]).toEqual([expect.any(Number), expect.any(Number)]);
    putMember(f.sql, {
      kind: "leaf",
      id: "kim",
      verifier: "person",
      externalId: "kim@example.com",
      body: {},
    });
    putWire(f.sql, { ...admin, id: "kim", who: "kim" as MemberId });
    expect(await line(f, "kim")).toBeUndefined();
    f.advance(28 * DAY);
    expect(await line(f, "owner")).toBeUndefined();
  });
  scenario("the map of a new kitshn says nothing", async (f) => {
    moveAtOnce(f.sql, Date.now());
    await step(f);
    // No machine ever had other rules, so nothing has to end first.
    await step(f, 1);
    expect(identitySwitchState(f.sql)).toBe("on");
    expect(await line(f, "owner")).toBeUndefined();
  });
  scenario("a new kitshn that has a machine already waits for its old rules to end", async (f) => {
    f.machines.set("box", true);
    putCard(f.sql, place("box"));
    moveAtOnce(f.sql, Date.now());
    await step(f);
    await step(f, 1);
    expect(identitySwitchState(f.sql)).toBe("starting");
    await step(f, DRAIN_MS);
    expect(identitySwitchState(f.sql)).toBe("on");
  });
  scenario("it waits for Resume after a copy came back, also for a new kitshn", async (f) => {
    moveAtOnce(f.sql, Date.now());
    const returned = {
      madeAt: 1,
      returnedAt: 1,
      seal: "",
      filesGone: true,
      address: "",
      sameAccount: true,
      checked: true,
      before: null,
      ownKeys: true,
      combinedApprovals: "on" as const,
      owners: [{ id: "owner", wire: null, was: "person" as const }],
      named: [],
      leftovers: { closed: [], done: true },
      sitesChecked: true,
      resumedAt: null,
      settled: false,
    };
    putReturned(f.sql, returned);
    for (let day = 0; day < 3; day++) await step(f, DAY);
    expect([identitySwitchState(f.sql), moveDue(f.sql)]).toEqual(["off", null]);
    endReturn(f.sql, Date.now());
    await step(f);
    expect(identitySwitchState(f.sql)).toBe("starting");
  });
  for (const push of ["arrives", "fails"])
    scenario(
      `a reminder that is due with it ${push}, and the move is on time and leaves its rows`,
      async (f) => {
        putCard(f.sql, place("box"));
        putCard(f.sql, place("shed"));
        const keys = { p256dh: "p", auth: "a" };
        writeDevices(f.sql, "owner", [{ id: "phone", endpoint: "phone", keys, label: null, createdAt: 1 }]);
        const map = f.map as unknown as {
          deliverPush(targets: unknown, message: { title: string }): Promise<unknown>;
          nextAlarm(sql: SqlStorage, now: number, due: null): number;
        };
        const titles: string[] = [];
        vi.spyOn(map, "deliverPush").mockImplementation(async (_targets, { title }) => {
          titles.push(title);
          if (push === "fails") throw new Error("The push service is away.");
        });
        const due = Date.now() + 60 * MINUTE;
        putMeta(f.sql, MOVE_KEY, JSON.stringify({ due, from: Date.now() }));
        const rang = { at: due - 6 * 60 * MINUTE, times: 3, rank: 0 };
        const later = { ...rang, until: due + DAY };
        const quiet = () => JSON.parse(getMeta(f.sql, "notify_quiet")!) as { owner: Record<string, object> };
        const things = { "machine:box": { ...rang, until: due }, "machine:shed": later };
        putMeta(f.sql, "notify_quiet", JSON.stringify({ owner: things }));
        putMeta(f.sql, "notify_quiet_hours:owner", "6");
        // Both wait for the same alarm.
        expect(map.nextAlarm(f.sql, Date.now(), null)).toBeLessThanOrEqual(due);
        await step(f, due - Date.now() - 1000);
        expect([identitySwitchState(f.sql), titles]).toEqual(["off", []]);
        await step(f, 1000);
        expect(identitySwitchState(f.sql)).toBe("starting");
        expect(titles).toEqual(["box is still offline"]);
        await step(f, DRAIN_MS);
        expect(identitySwitchState(f.sql)).toBe("on");
        expect(quiet().owner).toMatchObject({ "machine:box": { done: true }, "machine:shed": later });
        expect(getMeta(f.sql, "notify_quiet_hours:owner")).toBe("6");
        // It rang once, and the next one comes after the move as before.
        await step(f, DAY - DRAIN_MS);
        // The daily look at GitHub takes a wake for itself.
        await step(f);
        expect(titles).toEqual(["box is still offline", "shed is still offline"]);
      },
    );
  describe("with a request that is open", () => {
    const person = (f: F, id: string) =>
      putMember(f.sql, {
        kind: "leaf",
        id,
        verifier: "person",
        externalId: `${id}@example.com`,
        body: { name: id },
      });
    /** Sam manages the groups, and sees nothing of the garden. Kim is in no group yet. */
    const crew = (f: F) => {
      person(f, "kim");
      putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } });
      putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
      putCard(f.sql, card("menu", { roomId: "garden" }));
      const wire = (id: string, more: object) => putWire(f.sql, { ...admin, id, ...more } as never);
      wire("manages", { who: "sam", ops: ["member.set", "change.undo"] });
      wire("crew", { who: "crew", targetId: "garden", level: "view" });
    };
    const joins = (f: F, memberIds = ["kim"]) =>
      f.op(
        "member.set",
        { kind: "set", memberId: "crew", ...exactly(f.sql, "crew", memberIds) },
        { person: "sam", passkey: false },
      );
    const inCrew = (f: F) =>
      loadGraph(f.sql)
        .leavesOf.get("crew")!
        .has("kim" as MemberId);

    scenario(
      "an owner whose control needs a passkey proves it with the yes, and then the change runs",
      async (f) => {
        crew(f);
        await moves(f);
        putWire(f.sql, { ...admin, needsPasskey: true });
        const asked = await joins(f);
        const answer = (passkey: boolean) => f.op("ask.answer", approve(asked), { person: "owner", passkey });
        expect(await answer(false)).toMatchObject({ ok: false });
        expect(await answer(true)).toMatchObject({ ok: true });
        expect(await joins(f)).toMatchObject({ ok: true });
        expect(inCrew(f)).toBe(true);
      },
    );
    scenario("an approver proves a passkey where only their own access needs one", async (f) => {
      crew(f);
      await moves(f);
      person(f, "lee");
      putWire(f.sql, { ...admin, id: "manages", who: "sam", ops: ["member.set"], asks: "lee" } as never);
      putWire(f.sql, { ...admin, id: "lee", who: "lee", ops: ["member.set"] } as never);
      putWire(f.sql, { ...admin, id: "lees", who: "lee", targetId: "garden", needsPasskey: true } as never);
      const asked = await joins(f);
      const answer = (passkey: boolean) => f.op("ask.answer", approve(asked), { person: "lee", passkey });
      expect(await answer(false)).toMatchObject({ ok: false });
      expect(await joins(f)).toMatchObject({ ok: false, askId: approve(asked).askId });
      expect(await answer(true)).toMatchObject({ ok: true });
      expect(await joins(f)).toMatchObject({ ok: true });
      expect(inCrew(f)).toBe(true);
    });
    scenario("the Undo of a change from before it asks an owner where the change itself would", async (f) => {
      crew(f);
      expect(
        await f.op("member.set", { kind: "set", memberId: "crew", name: "Crew", add: ["kim"] }),
      ).toMatchObject({ ok: true });
      const gone = (await joins(f, [])) as unknown as { data: { changeId: string } };
      await moves(f);
      const undo = () =>
        f.op("change.undo", { changeId: gone.data.changeId }, { person: "sam", passkey: false });
      const asked = await undo();
      expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
      expect(inCrew(f)).toBe(false);
      expect(await f.op("ask.answer", approve(asked))).toMatchObject({ ok: true });
      expect(await undo()).toMatchObject({ ok: true });
      expect(inCrew(f)).toBe(true);
    });
  });
});
describe("what nobody expects", () => {
  const DAY = 24 * 60 * MINUTE;
  const kept = () => {
    vi.spyOn(Copies.prototype, "keeps", "get").mockReturnValue(true);
    return vi.spyOn(Copies.prototype, "beforeMove").mockResolvedValue();
  };
  scenario("an error after the copy makes no copy each minute", async (f) => {
    const copies = kept();
    f.sql.exec(
      "CREATE TRIGGER full BEFORE INSERT ON meta WHEN NEW.key='identity-switch' BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    for (let i = 0; i < 6; i++) {
      await f.map.alarm();
      f.advance(MINUTE);
    }
    expect([identitySwitchState(f.sql), copies.mock.calls.length]).toEqual(["off", 1]);
    f.sql.exec("DROP TRIGGER full");
    f.advance(DAY);
    await f.map.alarm();
    expect(identitySwitchState(f.sql)).toBe("starting");
  });
  scenario("Health says why the last step did not work", async (f) => {
    kept();
    await f.map.alarm();
    f.live.session = "24h";
    f.advance(DRAIN_MS);
    await f.map.alarm();
    expect(identitySwitchState(f.sql)).toBe("off");
    expect(moveWaits(f.sql, Date.now())).toMatchObject({
      text: expect.stringContaining("installer"),
      command: expect.stringContaining("install.sh"),
    });
  });
  scenario("a new kitshn whose passkey login comes a moment later tries again in an hour", async (f) => {
    kept();
    moveAtOnce(f.sql, Date.now());
    f.live.session = "24h";
    await f.map.alarm();
    f.live.session = "10m";
    f.advance(60 * MINUTE);
    await f.map.alarm();
    expect(identitySwitchState(f.sql)).toBe("starting");
  });
});

describe("a share whose approver is no person", () => {
  const DAY = 24 * 60 * MINUTE;
  type Kitshn = Awaited<ReturnType<typeof fixture>>;
  const text = (names: string) =>
    `No person can approve what these shares ask for: ${names}. With combined approvals an agent cannot approve. Name a person as the approver, or change the share.`;
  const garden = (f: Kitshn) => {
    putRoom(f.sql, { id: "garden", name: "Garden" } as never);
    const login = (id: string, verifier: string, body: object = {}) =>
      putMember(f.sql, {
        kind: "leaf",
        id,
        verifier,
        externalId: verifier === "person" ? id + "@example.com" : id + "-client",
        body: { name: id, ...body },
      } as never);
    login("helper", "token");
    login("second", "token");
    login("lee", "person");
    login("visitor", "person", { guest: true });
  };
  const group = (f: Kitshn, id: string, ...members: string[]) => {
    putMember(f.sql, { kind: "set", id, body: { name: id } } as never);
    for (const each of members) addMemberEdge(f.sql, id as never, each as never);
  };
  const asks = (f: Kitshn, approver: string, more: object = {}) =>
    putWire(f.sql, {
      ...admin,
      id: "asks",
      targetId: "garden",
      who: "bot",
      asks: approver,
      ...more,
    } as never);
  const changed = (f: Kitshn) =>
    f.sql.exec("UPDATE meta SET value=? WHERE key='graph_revision'", crypto.randomUUID());
  const held = async (f: Kitshn) => {
    changed(f);
    return codes(await f.status()).includes("approvers");
  };
  const cases: [string, boolean, (f: Kitshn) => void][] = [
    ["an agent alone", true, (f) => asks(f, "helper")],
    ["a group of agents", true, (f) => (group(f, "crew", "helper", "second"), asks(f, "crew"))],
    ["a group with one person", false, (f) => (group(f, "crew", "helper", "lee"), asks(f, "crew"))],
    [
      "a group in a group, with a person",
      false,
      (f) => {
        group(f, "inner", "lee");
        group(f, "crew", "helper", "inner");
        asks(f, "crew");
      },
    ],
    ["an empty group", true, (f) => (group(f, "crew"), asks(f, "crew"))],
    ["a guest", true, (f) => asks(f, "visitor")],
    ["a person", false, (f) => asks(f, "lee")],
    ["everyone", false, (f) => asks(f, "everyone")],
    ["a share that has ended", false, (f) => asks(f, "helper", { endsAt: Date.now() - 1000 })],
    ["a share that ends later", true, (f) => asks(f, "helper", { endsAt: Date.now() + 90 * DAY })],
    ["a share that asks nobody", false, (f) => asks(f, null as never)],
  ];
  for (const [what, stops, make] of cases)
    scenario(`${what}: ${stops ? "holds it back" : "goes on"}`, async (f) => {
      garden(f);
      make(f);
      expect(await held(f)).toBe(stops);
      expect(await f.start()).toBe(stops ? "off" : "starting");
    });
  for (const [what, stops, approvers, who = "bot", self = true] of [
    ["two people", false, ["owner", "lee"]],
    ["a person and an agent", true, ["owner", "helper"]],
    ["one person and a group with the same person and an agent", true, ["lee", "crew"]],
    [
      "one group whose only person has the share, and may not approve for themselves",
      true,
      ["crew"],
      "lee",
      false,
    ],
    ["the same where they may", false, ["crew"], "lee"],
  ] as [string, boolean, string[], string?, boolean?][])
    scenario(`approvals of ${what}: ${stops ? "holds it back" : "goes on"}`, async (f) => {
      garden(f);
      group(f, "crew", "helper", "lee");
      await f.turnOn();
      f.share(combined(approvers, { id: "pair", level: "control", who: who as MemberId }, false, self));
      // As a version left it in which somebody could turn them off.
      putMeta(f.sql, IDENTITY_SWITCH_KEY, '{"state":"off"}');
      changed(f);
      expect(await held(f)).toBe(stops);
      expect(await f.start()).toBe(stops ? "off" : "on");
    });
  for (const [what, right, stops] of [
    ["who holds nothing there", null, true],
    ["who needs a yes for it themselves", { asks: "owner" }, true],
    ["who holds only a part of it", { ops: ["room.rename"] }, true],
    ["who holds it with a passkey", { needsPasskey: true }, false],
    ["who holds it", {}, false],
  ] as [string, object | null, boolean][])
    scenario(
      `an agent that can answer, and a person ${what}: ${stops ? "holds it back" : "goes on"}`,
      async (f) => {
        garden(f);
        group(f, "crew", "helper", "lee");
        asks(f, "crew");
        const gives = { ...admin, targetId: "garden" };
        putWire(f.sql, { ...gives, id: "helpers", who: "helper" as MemberId });
        if (right) putWire(f.sql, { ...gives, id: "lees", who: "lee" as MemberId, ...right });
        expect(await held(f)).toBe(stops);
      },
    );
  scenario(
    "an approver whose Member somebody removes: kitshn refuses that while the share needs them",
    async (f) => {
      garden(f);
      asks(f, "lee");
      changed(f);
      expect(await f.op("member.delete", { memberId: "lee" })).toMatchObject({
        ok: false,
        error: { code: "invalid" },
      });
      expect(await held(f)).toBe(false);
    },
  );
  scenario("the last person leaves the group of a share", async (f) => {
    garden(f);
    group(f, "crew", "helper", "lee");
    asks(f, "crew");
    expect(await held(f)).toBe(false);
    expect(await f.op("member.delete", { memberId: "lee" })).toMatchObject({ ok: true });
    expect(await held(f)).toBe(true);
  });
  scenario(
    "kitshn waits, Health and Settings name it from the first hour, and it moves after a change",
    async (f) => {
      vi.spyOn(Copies.prototype, "keeps", "get").mockReturnValue(true);
      const copies = vi.spyOn(Copies.prototype, "beforeMove").mockResolvedValue();
      garden(f);
      asks(f, "helper");
      changed(f);
      await f.map.alarm();
      const waits = { text: text('"bot in Garden"') };
      expect(moveWaits(f.sql, Date.now())).toEqual(waits);
      expect((await f.status()).blockers).toEqual([{ code: "approvers", message: waits.text }]);
      for (let day = 0; day < 3; day++) {
        f.advance(DAY + MINUTE);
        await f.map.alarm();
        expect(identitySwitchState(f.sql)).toBe("off");
      }
      expect(copies).not.toHaveBeenCalled();
      expect(moveWaits(f.sql, Date.now())).toEqual(waits);
      asks(f, "lee");
      changed(f);
      expect(moveWaits(f.sql, Date.now())).toBeNull();
      f.advance(DAY + MINUTE);
      await f.map.alarm();
      f.advance(DRAIN_MS);
      await f.map.alarm();
      expect(identitySwitchState(f.sql)).toBe("on");
    },
  );
  scenario("a share that comes during the two minutes ends the start", async (f) => {
    garden(f);
    changed(f);
    expect(await f.start()).toBe("starting");
    asks(f, "helper");
    changed(f);
    f.advance(DRAIN_MS);
    await f.map.alarm();
    expect(identitySwitchState(f.sql)).toBe("off");
  });
});

describe("a Cloudflare account that takes the second step of a sign-in provider for the passkey", () => {
  const ON = { session_duration: "24h", amr_matching_enabled: true };
  type Kitshn = Awaited<ReturnType<typeof fixture>>;
  const garden = async (f: Kitshn) => {
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    putMember(f.sql, {
      kind: "leaf",
      id: "lee",
      verifier: "person",
      externalId: "lee@example.com",
      body: {},
    });
    await f.turnOn();
    f.share(
      combined([], { id: "sams", who: "sam", level: "control" }, true),
      combined([], { id: "lees", who: "lee", level: "control" }),
      combined(["sam", "lee"], { id: "bots", level: "control" }),
    );
  };
  const rename = (f: Kitshn) =>
    f.op("room.rename", { roomId: "garden", name: "Yard" }, { person: "bot", passkey: false });
  const mine = (f: Kitshn, age = 0) =>
    f.op("room.rename", { roomId: "garden", name: "Mine" }, { person: "sam", age });
  const health = async (f: Kitshn) => {
    const response = await f.fetchAs("owner", "/api/installation");
    return (await response.json<{ passkeyLogin: { text: string } | null }>()).passkeyLogin?.text ?? null;
  };
  /** An owner repaired it, kitshn looked, and logins from now on count. */
  const off = async (f: Kitshn) => {
    f.live.mfa = undefined;
    f.advance(MINUTE);
    expect(await health(f)).toBeNull();
    f.advance(1000);
  };

  scenario("holds the start back, and names the switch at Cloudflare", async (f) => {
    f.live.mfa = ON;
    expect(codes(await f.status())).toEqual(["passkey-account"]);
    expect(await f.start()).toBe("off");
    f.live.mfa = { session_duration: "24h" };
    f.advance(MINUTE);
    expect(codes(await f.status())).toEqual([]);
    f.advance(1000);
    expect(await f.start()).toBe("starting");
  });
  scenario("later: a request with a yes in it ends, and a new one works once it is off", async (f) => {
    await garden(f);
    const asked = approve(await rename(f));
    expect(await f.op("ask.answer", asked, { person: "sam" })).toMatchObject({ ok: true });
    expect(await health(f)).toBeNull();
    f.live.mfa = ON;
    f.advance(MINUTE);
    expect(await health(f)).toContain("Use identity provider MFA");
    // The request ends with the yes in it, and nobody is asked for what nobody can give.
    expect((await f.op("ask.answer", asked, { person: "lee", passkey: false })).ok).toBe(false);
    expect((await f.view("sam", asked.askId))?.state).toBe("stale");
    expect(await rename(f)).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(await mine(f)).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(getRoom(f.sql, "garden")!.name).toBe("Garden");
    await off(f);
    const again = approve(await rename(f));
    expect(again.askId).not.toBe(asked.askId);
    expect(await f.op("ask.answer", again, { person: "sam" })).toMatchObject({ ok: true });
    expect(await f.op("ask.answer", again, { person: "lee", passkey: false })).toMatchObject({ ok: true });
    expect(await rename(f)).toMatchObject({ ok: true });
    expect(getRoom(f.sql, "garden")!.name).toBe("Yard");
  });
  scenario("a setting that kitshn cannot read opens nothing: such a share is refused", async (f) => {
    await garden(f);
    expect(await rename(f)).toMatchObject({ askId: expect.any(String) });
    for (const broken of ["{", "null", '{"state":"maybe"}']) {
      f.sql.exec("UPDATE meta SET value=? WHERE key='identity-switch'", broken);
      expect(await rename(f), broken).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(await f.op("room.rename", { roomId: "garden", name: "Mine" }, { person: "bot" })).toMatchObject({
        ok: false,
      });
    }
    expect(getRoom(f.sql, "garden")!.name).toBe("Garden");
    // Nor does one about a Pause, which stops everything until somebody repaired it.
    f.sql.exec("INSERT OR REPLACE INTO meta(key,value) VALUES ('pause_mode','maybe')");
    expect((await mine(f)).ok).toBe(false);
  });
  scenario(
    "Health says while every full control asks for a passkey, before the move and after it",
    async (f) => {
      const only = async () =>
        (await (await f.fetchAs("owner", "/api/installation")).json<{ passkeyOnly: boolean }>()).passkeyOnly;
      const control = (who: string, needsPasskey: boolean) =>
        putWire(f.sql, {
          id: "w-" + who,
          who,
          targetKind: "room",
          targetId: KITSHN_ROOM_ID,
          level: "control",
          ops: null,
          needsPasskey,
          asks: null,
          endsAt: null,
        });
      const each = async () => {
        expect(await only()).toBe(false);
        f.sql.exec("DELETE FROM wires WHERE target_id=?", KITSHN_ROOM_ID);
        control("owner", true);
        expect(await only()).toBe(true);
        control("sam", true);
        expect(await only()).toBe(true);
        control("sam", false);
        expect(await only()).toBe(false);
      };
      await each();
      await f.turnOn();
      await each();
    },
  );
  scenario("a token that may not read the account: Health says which right it needs", async (f) => {
    await garden(f);
    f.live.mfa = "refused";
    f.advance(MINUTE);
    expect(await health(f)).toContain("Organizations, Identity Providers, and Groups > Read");
    expect(await mine(f)).toMatchObject({ ok: false, error: { code: "refused" } });
    // Nobody is asked for what nobody can give.
    expect(await rename(f)).toMatchObject({ ok: false, error: { code: "refused" } });
  });
  scenario("an outage of Cloudflare is no entry in Health", async (f) => {
    await garden(f);
    f.live.down = true;
    f.advance(MINUTE);
    expect(await health(f)).toBeNull();
  });
  const byPasskey = (f: Kitshn) => {
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    putWire(f.sql, { ...admin, id: "sams", targetId: "garden", who: "sam" as MemberId, needsPasskey: true });
  };
  scenario("counts for the approvals from before too, and Health says so", async (f) => {
    byPasskey(f);
    f.live.mfa = ON;
    expect(await mine(f)).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(getRoom(f.sql, "garden")!.name).toBe("Garden");
    expect(await health(f)).toContain("Use identity provider MFA");
    await off(f);
    expect(await mine(f)).toMatchObject({ ok: true });
  });
  scenario("the approvals from before wait for no outage and no right of the token", async (f) => {
    byPasskey(f);
    f.live.mfa = "refused";
    expect(await mine(f)).toMatchObject({ ok: true });
    expect(await health(f)).toBeNull();
    f.live.down = true;
    f.advance(MINUTE);
    expect(await mine(f)).toMatchObject({ ok: true });
  });
  scenario("a Pause needs no passkey, and Health goes on to say why", async (f) => {
    await garden(f);
    f.live.mfa = ON;
    f.advance(MINUTE);
    expect(await f.op("pause.set", { paused: true })).toMatchObject({ ok: true });
    expect(await health(f)).toContain("Use identity provider MFA");
  });
  scenario("kitshn remembers it over a sleep, and does not write it again at each look", async (f) => {
    byPasskey(f);
    const stored = () => getMeta(f.sql, PASSKEY_TRUST_KEY);
    await mine(f);
    expect(stored()).toBeNull();
    f.live.mfa = ON;
    f.advance(MINUTE);
    await mine(f);
    expect([stored(), passkeyTrustedFrom(f.sql)]).toEqual(["now", Infinity]);
    // An outage after that: nobody knows better, so none counts.
    f.live.down = true;
    f.advance(MINUTE);
    expect((await mine(f)).ok).toBe(false);
    f.live.down = false;
    await off(f);
    const since = stored();
    expect(Number(since)).toBeLessThan(Date.now());
    f.advance(MINUTE);
    expect(await mine(f)).toMatchObject({ ok: true });
    expect(stored()).toBe(since);
  });
  scenario("Health goes on to say it when kitshn cannot look any more", async (f) => {
    byPasskey(f);
    f.live.mfa = ON;
    expect((await mine(f)).ok).toBe(false);
    // The token loses its right, or Cloudflare is away. The approvals from before still refuse.
    f.live.mfa = "refused";
    f.advance(MINUTE);
    expect((await mine(f)).ok).toBe(false);
    expect(await health(f)).toContain("Organizations, Identity Providers, and Groups > Read");
    f.live.down = true;
    f.advance(MINUTE);
    expect(await health(f)).toContain("Use identity provider MFA");
  });
  scenario("the same without a Cloudflare token, with the approvals of now", async (f) => {
    await garden(f);
    f.live.mfa = ON;
    f.advance(MINUTE);
    await health(f);
    const map = f.map as unknown as { env: { CLOUDFLARE_API_TOKEN: string }; observedPasskey: unknown };
    map.env.CLOUDFLARE_API_TOKEN = "";
    map.observedPasskey = undefined;
    expect(await health(f)).toContain("Use identity provider MFA");
    const said = await mine(f);
    expect(said).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(JSON.stringify(said)).not.toContain("then use your passkey again");
  });
  scenario("only an owner reads what is wrong", async (f) => {
    byPasskey(f);
    f.live.mfa = ON;
    const said = async (person: string) =>
      JSON.stringify(await f.op("room.rename", { roomId: "garden", name: "Mine" }, { person }));
    expect(await said("owner")).toContain("Use identity provider MFA");
    expect(await said("sam")).toContain("An owner reads in Health what to do.");
    expect(await said("sam")).not.toContain("provider");
  });
  it("counts during a move to another address too", () =>
    runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (object, state) => {
      const f = await fixture(object, state, { ACCESS_PASSKEY_AUD: "step,step2" });
      byPasskey(f);
      expect(await mine(f)).toMatchObject({ ok: true });
      f.live.mfa = ON;
      f.advance(MINUTE);
      expect((await mine(f)).ok).toBe(false);
      expect(await health(f)).toContain("Use identity provider MFA");
    }));
});

scenario(
  "an answer counts only for the person whose page sent it, also when another tab signed in since",
  async (f) => {
    putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } });
    for (const id of ["sam", "owner"]) addMemberEdge(f.sql, "crew", id);
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    await f.turnOn();
    putWire(f.sql, { ...admin, id: "sams", targetId: "garden", who: "sam" as MemberId });
    f.share(combined(["crew"], { level: "control" }));
    const asked = await f.op(
      "room.rename",
      { roomId: "garden", name: "Yard" },
      { person: "bot", passkey: false },
    );
    const { askId } = approve(asked);
    const row = (await f.view("sam", askId))!.rows[0]!;
    const response = { requestId: askId, rowId: row.id, nonce: row.nonce, action: "approve" };
    const send = async (person: string) =>
      (await f.identity(person, "/api/identity/respond", { response, viewer: "sam" })).status;
    expect(await send("owner")).toBe(409);
    expect((await f.view("sam", askId))?.state).toBe("pending");
    expect(await send("sam")).toBe(200);
  },
);
