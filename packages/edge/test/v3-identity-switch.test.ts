import { fateOfMeta } from "../src/v3/db/moves.ts";
import { endReturn, putReturned } from "../src/v3/kernel/closed.ts";
import { Copies } from "../src/v3/kernel/copies.ts";
import { BOOKMARK_KEY, MOVE_KEY, moveAtOnce, moveDue, moveWaits } from "../src/v3/kernel/identity-move.ts";
import { identitySwitchState, offByInstaller } from "../src/v3/kernel/identity-switch.ts";
import { CALLER_HEADER } from "../src/v3/kernel/router.ts";
import { writeDevices } from "../src/v3/kernel/parity.ts";
import { testClock } from "./clock.ts";
import { copiedRows } from "./copy.ts";
import {
  COMBINED_LIMIT,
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
  MEMBER_HEADER,
} from "@kitshn/core";
import { canonicalJson } from "@kitshn/core/client";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, afterEach, expect, it, vi } from "vitest";
import { IDENTITY_SWITCH_KEY, PROJECTION_DRAIN_KEY } from "../src/v3/db/identity-migration.ts";
import { pauseModeOf } from "../src/v3/kernel/op.ts";
import { changeIdentity, identitySnapshot, type IdentityChange } from "../src/v3/db/identity-store.ts";
import {
  addMemberEdge,
  deleteMeta,
  deleteWire,
  getAsk,
  getMeta,
  identityEnabled,
  LAST_REPORTS_KEY,
  leafIdOf,
  putCard,
  putMember,
  putMeta,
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
    turnOn: async () => {
      expect(await op("identity.set", { enabled: true })).toMatchObject({ ok: true });
      clock.passes(DRAIN_MS);
      await map.alarm();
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
    /** An owner reads what ends before they turn it off. */
    set: async (enabled: boolean, extra: object = {}) =>
      op("identity.set", { enabled, ...(enabled ? {} : confirms(await status(true))), ...extra }),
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
const confirms = ({ offConfirm }: IdentityStatus) => (offConfirm === null ? {} : { confirm: offConfirm });
const place = (id: string) => card(id, { capabilities: { place: {} } });
const codes = (status: IdentityStatus) => status.blockers.map((each) => each.code);

scenario("starts, waits for the machine leases, and turns on by the alarm", async (f) => {
  expect(await f.status()).toEqual({
    state: "off",
    readyAt: null,
    blockers: [],
    startNotes: [],
    offEnds: [],
    offConfirm: null,
    moves: true,
    movesAt: null,
    suspendedWires: 0,
  });
  const started = await f.set(true);
  expect(started).toEqual({
    ok: true,
    data: {
      state: "starting",
      readyAt: expect.any(Number),
      blockers: [],
      startNotes: [],
      offEnds: [],
      offConfirm: null,
      moves: false,
      movesAt: null,
      suspendedWires: 0,
    },
  });
  const readyAt = started.ok ? started.data.readyAt! : 0;
  // A retry keeps the deadline.
  expect(await f.set(true)).toMatchObject({ ok: true, data: { state: "starting", readyAt } });
  await f.map.alarm();
  expect((await f.status()).state).toBe("starting");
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

scenario("a cancel ends the drain, and the old alarm cannot turn it on", async (f) => {
  await f.set(true);
  expect(await f.set(false)).toMatchObject({ ok: true, data: { state: "off", readyAt: null } });
  expect(getMeta(f.sql, PROJECTION_DRAIN_KEY)).toBeNull();
  f.advance(DRAIN_MS);
  await f.map.alarm();
  expect((await f.status()).state).toBe("off");
  expect(identityEnabled(f.sql)).toBe(false);
  // A new start waits for its own whole drain.
  const again = await f.set(true);
  expect(again.ok && again.data.readyAt! - Date.now()).toBeGreaterThan(DRAIN_MS - 5000);
  expect(await f.set(false)).toMatchObject({ ok: true });
  expect(await f.set(false)).toMatchObject({ ok: true, data: { state: "off" } });
});

scenario("turns off at once, during a Pause too, and on again without a wait", async (f) => {
  await f.set(true);
  f.advance(DRAIN_MS);
  await f.map.alarm();
  const marked = () => f.fetchAs("owner", "/api/state", { headers: { "Kitshn-Identity": "1" } });
  expect((await marked()).status).toBe(200);
  const stranger = await f.fetchAs("stranger", "/api/state", { headers: { "Kitshn-Identity": "1" } });
  expect([stranger.status, stranger.headers.get(MEMBER_HEADER)]).toEqual([403, "none"]);

  expect(await f.op("pause.set", { paused: true })).toMatchObject({ ok: true });
  expect(await f.set(false)).toMatchObject({ ok: true, data: { state: "off" } });
  expect(await f.map.identityUiEnabled()).toBe(false);
  // An open tab learns that its page is stale. A page without the marker works.
  const stale = await marked();
  expect([stale.status, stale.headers.get("Kitshn-Identity")]).toEqual([403, "off"]);
  // It is no sign that nothing is shared any more, so the map stays.
  expect(stale.headers.get(MEMBER_HEADER)).toBeNull();
  expect((await f.fetchAs("owner", "/api/state")).status).toBe(200);
  expect(await f.set(true)).toMatchObject({ ok: false, error: { code: "refused" } });

  expect(await f.op("pause.set", { paused: false })).toMatchObject({ ok: true });
  expect(await f.set(true)).toMatchObject({ ok: true, data: { state: "on" } });
  expect((await marked()).status).toBe(200);
});

scenario("the map stays readable while a combined Wire is suspended", async (f) => {
  await f.set(true);
  f.advance(DRAIN_MS);
  await f.map.alarm();
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  const { revision } = identitySnapshot(f.sql);
  const requirements = ["owner", "sam"].map((memberId) => ({
    kind: "approval" as const,
    self: true,
    memberId: memberId as MemberId,
  }));
  const both = {
    id: "both",
    targetKind: "room" as const,
    targetId: "garden",
    who: "sam",
    level: "control" as const,
    ops: null,
    endsAt: null,
    requirements,
  };
  changeIdentity(
    f.storage,
    { revision, wires: [both] },
    {
      extendedWrites: true,
      supported: () => true,
      authorize: () => true,
    },
  );
  expect((await f.fetchAs("owner", "/api/state")).status).toBe(403);
  expect(await f.set(false)).toMatchObject({ ok: true, data: { state: "off", suspendedWires: 1 } });
  expect((await f.fetchAs("owner", "/api/state")).status).toBe(200);
});

scenario("only an owner starts it, and needs no passkey, as kitshn does by itself", async (f) => {
  expect(await f.op("identity.set", { enabled: true }, { person: "sam" })).not.toMatchObject({ ok: true });
  expect(await f.op("identity.status", {}, { person: "sam" })).not.toMatchObject({ ok: true });
  expect((await f.status()).state).toBe("off");
  expect(await f.op("identity.set", { enabled: true }, { passkey: false })).toMatchObject({
    ok: true,
    data: { state: "starting" },
  });
});

scenario("a caller who loses control while Cloudflare answers starts nothing", async (f) => {
  putWire(f.sql, { ...admin, id: "second", who: "sam" as MemberId });
  const lose = (change: () => void) => {
    f.live.onRead = () => {
      f.live.onRead = () => {};
      change();
    };
  };
  lose(() => deleteWire(f.sql, "second"));
  const start = () => f.op("identity.set", { enabled: true }, { person: "sam" });
  expect(await start()).toMatchObject({ ok: false, error: { code: "refused" } });
  expect(getMeta(f.sql, PROJECTION_DRAIN_KEY)).toBeNull();
  // Past the time that the last answer of Cloudflare is reused.
  f.advance(60_000);
  putWire(f.sql, { ...admin, id: "second", who: "sam" as MemberId, endsAt: Date.now() + 60_000 });
  lose(() => f.advance(60_000));
  expect(await start()).toMatchObject({ ok: false, error: { code: "refused" } });
  expect((await f.status()).state).toBe("off");
  expect(f.history()).toEqual([]);
});

scenario("a login whose Member an owner gave to another person starts nothing", async (f) => {
  putWire(f.sql, { ...admin, id: "second", who: "sam" as MemberId });
  f.live.onRead = () => {
    f.live.onRead = () => {};
    putMember(f.sql, {
      kind: "leaf",
      id: "sam",
      verifier: "person",
      externalId: "new-sam@example.com",
      body: {},
    });
  };
  expect(await f.op("identity.set", { enabled: true }, { person: "sam" })).toMatchObject({
    ok: false,
    error: { code: "refused" },
  });
  expect((await f.status()).state).toBe("off");
  expect(await f.op("identity.set", { enabled: true }, { person: "new-sam" })).toMatchObject({
    ok: true,
    data: { state: "starting" },
  });
});

scenario("a changed passkey policy stops passkey calls, but not a Pause or the turn off", async (f) => {
  putWire(f.sql, { ...admin, needsPasskey: true });
  // Before the first start, the login alone counts, as it always did.
  f.live.session = "24h";
  expect(await f.op("room.create", { name: "Before", parentRoomId: null })).toMatchObject({
    ok: true,
  });
  f.live.session = "10m";
  // A look at Cloudflare counts for a minute.
  f.advance(MINUTE);
  await f.set(true);
  f.advance(DRAIN_MS);
  await f.map.alarm();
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
  expect(await f.set(true)).toMatchObject({ ok: false });
  expect(await f.set(false)).toMatchObject({ ok: true, data: { state: "off" } });

  f.live.down = false;
  f.live.session = "10m";
  f.advance(60_000);
  expect(await f.op("pause.set", { paused: false })).toMatchObject({ ok: true });
});

scenario("a person or device that a combined Wire asks stays until the Wire asks another", async (f) => {
  await f.set(true);
  f.advance(DRAIN_MS);
  await f.map.alarm();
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

scenario("what somebody approved before still runs, and what nobody answered yet ends", async (f) => {
  putCard(f.sql, place("place-a"));
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  const wire = { ...admin, who: "sam", asks: "owner", needsPasskey: true } as const;
  putWire(f.sql, { ...wire, id: "room", targetId: "garden" } as never);
  putWire(f.sql, { ...wire, id: "machine", targetKind: "card", targetId: "place-a" } as never);
  const online = vi.spyOn(ConnectBridge.prototype, "connected").mockReturnValue(true);
  const start = vi.spyOn(ConnectBridge.prototype, "startJob").mockRejectedValue(new Error("stub"));

  const create = () => f.op("room.create", { name: "Pond", parentRoomId: "garden" }, { person: "sam" });
  const run = (command: string) =>
    f.op("exec.run", { cardId: "place-a", argv: [command], detach: true }, { person: "sam" });
  const [asked, soon] = [await create(), await run("soon")];
  expect(await f.op("ask.answer", approve(asked))).toMatchObject({ ok: true });
  online.mockReturnValue(false);
  expect(await f.set(true)).toMatchObject({ ok: true });
  f.advance(DRAIN_MS);
  await f.map.alarm();
  online.mockReturnValue(true);
  expect(await f.op("ask.answer", approve(soon))).toMatchObject({ ok: false });
  expect(start).not.toHaveBeenCalled();
  expect(await create()).toMatchObject({ ok: true });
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

scenario("the turn off answers while Cloudflare hangs", async (f) => {
  await f.turnOn();
  f.advance(MINUTE);
  f.live.hangs = true;
  const off = await f.set(false);
  expect(off).toMatchObject({ ok: true, data: { state: "off" } });
  expect(off.ok && codes(off.data)).toContain("passkey-policy-unknown");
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
      line.change("bob can view pond, with approval from owner and sam, with no end."),
    ]),
  });
});

scenario("an old daemon stops the start, and an offline machine does not", async (f) => {
  putCard(f.sql, place("place-old"));
  putCard(f.sql, place("place-gone"));
  f.machines.set("place-old", false);
  expect(codes(await f.status())).toEqual(["old-machines"]);
  expect(await f.set(true)).toMatchObject({
    ok: false,
    error: { code: "refused", message: expect.stringMatching(/place-old/) },
  });
  expect(getMeta(f.sql, PROJECTION_DRAIN_KEY)).toBeNull();
  f.machines.set("place-old", null);
  expect(codes(await f.status())).toEqual([]);
  expect(await f.set(true)).toMatchObject({ ok: true, data: { state: "starting" } });
});

scenario(
  "an offline machine that may be old is named in the status and the request, and only then",
  async (f) => {
    expect((await f.status()).startNotes).toEqual([]);
    putCard(f.sql, place("place-gone"));
    putCard(f.sql, place("place-known"));
    putMeta(f.sql, LAST_REPORTS_KEY, JSON.stringify({ "place-known": { at: Date.now(), version: "abc" } }));
    const { startNotes } = await f.status();
    expect(startNotes).toEqual([
      expect.stringMatching(/current daemon: place-gone\. .*until it connects again/),
    ]);
    putWire(f.sql, { ...admin, id: "bot", who: "bot", asks: "owner" as MemberId });
    const asked = approve(await f.op("identity.set", { enabled: true }, { person: "bot", passkey: false }));
    const page = JSON.stringify(await (await f.fetchAs("owner", `/api/asks/${asked.askId}`)).json());
    expect(page).toContain("place-gone");
    expect(await f.set(true)).toMatchObject({ ok: true, data: { state: "starting", startNotes: [] } });
  },
);

for (const before of ["nobody said no", "somebody said no before"])
  scenario(
    `a no while the first start by hand keeps its copy ends that start, after ${before}`,
    async (f) => {
      if (before !== "nobody said no") await f.set(false);
      vi.spyOn(Copies.prototype, "keeps", "get").mockReturnValue(true);
      vi.spyOn(Copies.prototype, "beforeMove").mockImplementationOnce(async () => {
        expect(await f.set(false)).toMatchObject({ ok: true, data: { state: "off", moves: false } });
      });
      expect(await f.set(true)).toMatchObject({
        ok: false,
        error: { code: "refused", message: "Somebody said no while kitshn got ready. Nothing changed." },
      });
      expect(await f.status()).toMatchObject({ state: "off", moves: false });
      expect(await f.set(true)).toMatchObject({ ok: true, data: { state: "starting" } });
    },
  );

scenario("a passkey login that changes while the first start keeps its copy stops it", async (f) => {
  vi.spyOn(Copies.prototype, "keeps", "get").mockReturnValue(true);
  vi.spyOn(Copies.prototype, "beforeMove").mockImplementationOnce(async () => {
    f.live.session = "24h";
    f.advance(MINUTE);
  });
  expect(await f.set(true)).toMatchObject({ ok: false, error: { code: "refused" } });
  expect((await f.status()).state).toBe("off");
});

scenario(
  "the code changes with every share that ends, also with one that the text only counts",
  async (f) => {
    await f.turnOn();
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    const pair = (at: number, who = "sam") => combined(["owner", "sam"], { id: "pair-" + at, who });
    f.share(...Array.from({ length: 12 }, (_, at) => pair(at)));
    const old = await f.status();
    expect(old.offEnds[0]).toContain("and 2 more");
    f.share({ id: "pair-0", delete: true }, pair(20));
    const now = await f.status();
    expect(now.offEnds).toEqual(old.offEnds);
    const answer = await f.op("identity.set", { enabled: false, ...confirms(old) });
    expect(JSON.stringify(answer)).toContain("This code is not the current one.");
    expect(await f.op("identity.set", { enabled: false, ...confirms(now) })).toMatchObject({ ok: true });
  },
);

scenario("the name of a machine never reads like a sentence of kitshn", async (f) => {
  const name = "box. Every machine is current";
  putCard(f.sql, { ...place("place-box"), name } as never);
  expect((await f.status()).startNotes[0]).toContain(`daemon: "${name}". One with`);
  f.machines.set("place-box", false);
  expect((await f.status()).blockers[0]!.message).toBe(`Update these machines first: "${name}".`);
});

scenario("the first start by hand keeps a copy too, and starts nothing without it", async (f) => {
  vi.spyOn(Copies.prototype, "keeps", "get").mockReturnValue(true);
  const copy = vi.spyOn(Copies.prototype, "beforeMove").mockRejectedValueOnce(new Error("full"));
  expect(await f.set(true)).toMatchObject({
    ok: false,
    error: { code: "refused", message: expect.stringContaining("could not keep a copy") },
  });
  expect((await f.status()).state).toBe("off");
  copy.mockResolvedValue();
  await f.turnOn();
  expect(copy).toHaveBeenCalledTimes(2);
  // The next one loses nothing.
  await f.set(false);
  expect(await f.set(true)).toMatchObject({ ok: true, data: { state: "on" } });
  expect(copy).toHaveBeenCalledTimes(2);
});

for (const [who, from] of [
  ["a person in a terminal", { person: "owner", passkey: false }],
  ["an agent with full control", { person: "bot", passkey: false }],
] as const)
  scenario(`${who} reads what ends, and then turns it off`, async (f) => {
    putWire(f.sql, { ...admin, id: "bot", who: "bot" });
    await f.turnOn();
    const off = (more: object = {}) => f.op("identity.set", { enabled: false, ...more }, from);
    const first = await off();
    const { offConfirm, offEnds } = await f.status();
    expect(first).toMatchObject({ ok: false, error: { code: "refused" } });
    for (const part of [...offEnds, `"confirm":"${offConfirm}"`])
      expect(JSON.stringify(first)).toContain(JSON.stringify(part).slice(1, -1));
    expect((await off({ confirm: "0000" })).ok).toBe(false);
    // Another share ends too since they read it.
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    f.share(combined(["owner", "sam"], { id: "pair" }));
    expect((await off({ confirm: offConfirm })).ok).toBe(false);
    expect((await f.status()).state).toBe("on");
    expect(await off(confirms(await f.status()))).toMatchObject({ ok: true, data: { state: "off" } });
  });

scenario(
  "a script from before starts it with acceptOffline, and reads what to send to turn it off",
  async (f) => {
    putCard(f.sql, place("place-gone"));
    const input = { enabled: true, acceptOffline: ["place-gone"] };
    expect(await f.op("identity.set", input)).toMatchObject({ ok: true, data: { state: "starting" } });
    f.advance(DRAIN_MS);
    await f.map.alarm();
    const message = expect.stringMatching(/^Nothing changed\. .*"confirm":"\w+"/);
    const off = await f.op("identity.set", { enabled: false });
    expect(off).toMatchObject({ ok: false, error: { code: "refused", message } });
    // A Pause ends more at once, and asks for no code.
    expect(await f.op("pause.set", { paused: true }, { passkey: false })).toMatchObject({ ok: true });
    expect((await f.status()).state).toBe("on");
  },
);

scenario("the wait covers the leases that were sent while Cloudflare answered", async (f) => {
  f.live.onRead = () => {
    f.live.onRead = () => {};
    f.advance(30_000);
  };
  const started = await f.set(true);
  expect(started.ok && started.data.readyAt! - Date.now()).toBeGreaterThan(DRAIN_MS - 5000);
});

scenario(
  "a machine that drops or returns with an older daemon during the wait does not hold it up",
  async (f) => {
    putCard(f.sql, place("place-a"));
    putCard(f.sql, place("place-b"));
    f.machines.set("place-a", true);
    f.machines.set("place-b", true);
    expect(await f.set(true)).toMatchObject({ ok: true, data: { state: "starting" } });
    f.machines.set("place-a", null);
    f.machines.set("place-b", false);
    f.advance(DRAIN_MS);
    await f.map.alarm();
    expect((await f.status()).state).toBe("on");
    expect(machineProjectionMode(f.sql, "4.7.0", Date.now())).toBe("withhold");
  },
);

scenario(
  "an agent waits for a person to approve each change, and the approver sees what it costs",
  async (f) => {
    putWire(f.sql, { ...admin, id: "bot", who: "bot", asks: "owner" as MemberId });
    putCard(f.sql, place("place-gone"));
    const known = { "place-gone": { at: Date.now(), version: "abc" } };
    putMeta(f.sql, LAST_REPORTS_KEY, JSON.stringify(known));
    const change = async (input: object) => {
      const call = () => f.op("identity.set", input, { person: "bot", passkey: false });
      const asked = await call();
      if (asked.ok || !("askId" in asked)) throw new Error(JSON.stringify(asked));
      const ask = await (
        await f.fetchAs("owner", `/api/asks/${asked.askId}`)
      ).json<{ text: string; effects: string[]; decision: AskDecision; needsPasskey: boolean }>();
      const answer = {
        askId: asked.askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      };
      expect(await f.op("ask.answer", answer)).toMatchObject({ ok: true });
      return { ask, result: await call() };
    };
    const on = await change({ enabled: true });
    expect(on.ask.text).toBe("set combined approvals and trusted devices to true");
    const oneWay =
      "This kitshn can never go back to a release from before combined approvals, even after you turn this off.";
    const says = (what: string) => `Turns ${what} combined approvals and trusted devices.`;
    expect(on.ask.effects).toEqual([oneWay, COMBINED_LIMIT, says("on")]);
    expect(on.ask.decision).toEqual({
      headline: "Turn on combined approvals and trusted devices",
      lines: [line.final(oneWay), line.change(COMBINED_LIMIT), line.decides(says("on"))],
      undo: { lost: oneWay },
      access: "none",
    });
    expect(on.ask.needsPasskey).toBe(false);
    expect(on.result).toMatchObject({ ok: true, data: { state: "starting" } });
    const off = await change({ enabled: false });
    expect(off.ask.decision).toEqual({
      headline: "Turn off combined approvals and trusted devices",
      lines: [
        line.change(
          "Every open request ends, except one that asks a single person in the way from before. Whoever asked can ask again.",
        ),
        line.change(
          "What people approved ends for good: looks, terminals, ports, unused codes, reading a stored value or a copy again, later pushes to a preview, and the Actions and events that run by themselves on approvals.",
        ),
        line.change(
          "A deploy that runs on several approvals stops. It goes on if this comes on again within a day.",
        ),
        line.change(
          "A new app that somebody approved stays with whoever deploys it. So do its buttons, its builds, and what its service runs by itself.",
        ),
        line.change(
          "Shares that ask nobody or one person go on. So does access that somebody got for a while.",
        ),
        line.decides(says("off")),
      ],
      undo: "call",
      access: "none",
    });
    expect(off.ask.needsPasskey).toBe(false);
    expect(off.result).toMatchObject({ ok: true, data: { state: "off" } });
    // After the first time nothing is lost, but the shares that waited give access again.
    f.machines.set("place-gone", true);
    await f.turnOn();
    f.machines.set("place-gone", null);
    putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
    const endsAt = Date.now() + 60 * MINUTE;
    f.share(combined(["owner", "sam"], { endsAt }), combined(["owner"], { id: "one" }));
    expect(await f.set(false)).toMatchObject({ ok: true });
    const again = await change({ enabled: true });
    expect(again.ask.decision).toEqual({
      headline: "Turn on combined approvals and trusted devices",
      lines: [
        line.change(COMBINED_LIMIT),
        line.change("1 share that needs combined approvals gives access again."),
        line.decides(says("on")),
      ],
      undo: "call",
      access: { until: endsAt },
    });
    expect(again.result).toMatchObject({ ok: true, data: { state: "on" } });
  },
);

scenario("an agent with full control turns it on and off alone, as kitshn itself turns it on", async (f) => {
  putWire(f.sql, { ...admin, id: "bot", who: "bot" });
  const asBot = (enabled: boolean) => f.op("identity.set", { enabled }, { person: "bot", passkey: false });
  expect(await asBot(true)).toMatchObject({ ok: true, data: { state: "starting" } });
  expect(await asBot(false)).toMatchObject({ ok: true, data: { state: "off" } });
});

scenario("whoever the share names approves that an agent turns it on or off", async (f) => {
  putMember(f.sql, { kind: "leaf", id: "pad", verifier: "token", externalId: "pad-client", body: {} });
  putMember(f.sql, { kind: "set", id: "crew", body: { name: "Crew" } });
  for (const id of ["pad", "sam"]) {
    putWire(f.sql, { ...admin, id, who: id as MemberId });
    addMemberEdge(f.sql, "crew", id);
  }
  putWire(f.sql, { ...admin, id: "bot", who: "bot", asks: "crew" as MemberId });
  const asBot = (enabled = true) => f.op("identity.set", { enabled }, { person: "bot", passkey: false });
  for (const enabled of [true, false]) {
    const answer = approve(await asBot(enabled));
    const view = await f.fetchAs("sam", `/api/asks/${answer.askId}`);
    expect((await view.json<{ needsPasskey: boolean }>()).needsPasskey).toBe(false);
    expect(await f.op("ask.answer", answer, { person: "pad", passkey: false })).toMatchObject({ ok: true });
    expect(await asBot(enabled)).toMatchObject({ ok: true, data: { state: enabled ? "starting" : "off" } });
  }
  // A share that wants a person asks for a passkey.
  putWire(f.sql, { ...admin, id: "sam", who: "sam" as MemberId, needsPasskey: true });
  putWire(f.sql, { ...admin, id: "bot", who: "bot", asks: "sam" as MemberId });
  const answer = approve(await asBot());
  expect(await f.op("ask.answer", answer, { person: "sam", passkey: false })).toMatchObject({
    ok: false,
    error: { code: "passkey" },
  });
  expect(await f.op("ask.answer", answer, { person: "sam" })).toMatchObject({ ok: true });
});

scenario(
  "every map read and inbox answer says whether it is on, and a turn off reaches the inbox",
  async (f) => {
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

    const login = await f.fetchAs("owner", "/api/identity/capabilities", {
      ...post(),
      body: JSON.stringify({ version: 1 }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const events = await f.fetchAs("owner", "/api/identity/events", {
      headers: { origin, cookie, upgrade: "websocket" },
    });
    const socket = events.webSocket!;
    socket.accept();
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code)),
    );
    expect(await f.set(false)).toMatchObject({ ok: true, data: { state: "off" } });
    expect(await closed).toBe(4001);
    expect(await says("/api/identity/inbox", post({ cookie }))).toEqual([404, "off"]);
    expect(await says("/api/state")).toEqual([200, "off"]);
  },
);

scenario("an owner whose share needs a passkey can still reach the switch once it is on", async (f) => {
  putWire(f.sql, { ...admin, needsPasskey: true });
  expect(await f.set(true)).toMatchObject({ ok: true });
  f.advance(DRAIN_MS);
  await f.map.alarm();
  const state = async (person: string) =>
    (await f.fetchAs(person, "/api/state", { headers: { "Kitshn-Identity": "1" } })).json<object>();
  // A read needs no passkey, as before the switch.
  expect(await state("owner")).toMatchObject({ admin: true, canSwitchIdentity: true });
  expect(await state("sam")).toMatchObject({ admin: false, canSwitchIdentity: false });
  expect(await f.op("identity.status", {}, { passkey: false })).toMatchObject({ error: { code: "passkey" } });
  expect(await f.op("identity.status", {})).toMatchObject({ ok: true, data: { state: "on" } });
  expect(await f.set(false)).toMatchObject({ ok: true, data: { state: "off" } });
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
  await f.set(true);
  f.advance(DRAIN_MS);
  f.live.down = true;
  await f.map.alarm();
  expect((await f.status()).state).toBe("starting");
  f.advance(COMPLETION_GRACE_MS);
  await f.map.alarm();
  expect((await f.status()).state).toBe("off");
  expect(f.history()[0]).toMatch(/^Did not turn on combined approvals\. Could not read/);

  f.live.down = false;
  f.advance(60_000);
  expect(await f.set(true)).toMatchObject({ ok: true, data: { state: "starting" } });
  f.live.session = "24h";
  f.advance(DRAIN_MS);
  await f.map.alarm();
  expect(await f.status()).toMatchObject({ state: "off", blockers: [{ code: "passkey-policy" }] });
  expect(identityEnabled(f.sql)).toBe(false);
  expect(getMeta(f.sql, PROJECTION_DRAIN_KEY)).toBeNull();
});

scenario("a restart between the storage step and the switch finishes the start", async (f) => {
  await f.set(true);
  const starting = getMeta(f.sql, IDENTITY_SWITCH_KEY)!;
  f.advance(DRAIN_MS);
  await f.map.alarm();
  putMeta(f.sql, IDENTITY_SWITCH_KEY, starting);
  expect(await f.map.identityUiEnabled()).toBe(false);
  await f.map.alarm();
  expect((await f.status()).state).toBe("on");
  // An unreadable row runs nothing, and the owner can start again.
  putMeta(f.sql, IDENTITY_SWITCH_KEY, '{"state":"later"}');
  expect(await f.map.identityUiEnabled()).toBe(false);
  expect(await f.set(true)).toMatchObject({ ok: true, data: { state: "on" } });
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
      if (!on) {
        asking(false);
        expect(await f.set(false)).toMatchObject({ ok: true });
        // The ordinary rule enforces this share in full, so it stays on.
        expect(await f.status()).toMatchObject({ state: "off", suspendedWires: 0 });
      } else asking(false);
      const rename = (name: string) =>
        f.op("room.rename", { roomId: "garden", name }, { person: "sam", passkey: false });
      const ask = async (name: string) => approve(await rename(name));
      const first = await ask("Orchard");
      expect(await f.op("ask.answer", first, { person: "sam-work" })).toMatchObject({ ok: false });
      expect(getRoom(sql, "garden")?.name).toBe("Garden");
      expect(await f.op("ask.answer", first)).toMatchObject({ ok: true });
      expect(await rename("Orchard")).toMatchObject({ ok: true });
      expect(getRoom(sql, "garden")?.name).toBe("Orchard");
      if (!on) return;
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

// What a share says about a person's own requests stays while combined approvals are off again (#829).

/** Sam has two logins and an agent, all in the team. The work login controls everything, and combined approvals are off. */
async function ownRequests(f: Awaited<ReturnType<typeof fixture>>, ...shares: StoredPolicyWire[]) {
  await f.turnOn();
  const person = { kind: "leaf", verifier: "person", body: {} } as const;
  putMember(f.sql, { ...person, id: "sam-work", externalId: "sam-work@example.com" });
  putMember(f.sql, { kind: "identity", id: "Sam", body: { name: "Sam" } });
  for (const id of ["sam", "sam-work", "bot"]) addMemberEdge(f.sql, "Sam", id);
  putMember(f.sql, { kind: "set", id: "team", body: { name: "Team" } });
  for (const id of ["Sam", "owner"]) addMemberEdge(f.sql, "team", id);
  putRoom(f.sql, { id: "garden", name: "Garden", parentRoomId: null });
  putWire(f.sql, { ...admin, id: "work", who: "sam-work" as MemberId });
  f.share(...shares);
  expect(await f.set(false)).toMatchObject({ ok: true });
  const as = (person: string) => (name: string, input: unknown) =>
    f.op(name, input, { person, passkey: false });
  const [sam, work] = [as("sam"), as("sam-work")];
  return { sam, work, rename: (name = "New") => sam("room.rename", { roomId: "garden", name }) };
}
const NOT_OWN = "You can't approve your own request here. Somebody else from Team has to approve it.";
const refusedOwn = { ok: false, error: { code: "refused", message: NOT_OWN } };
const byTeam = (self: boolean, rest: Parameters<typeof combined>[1] = {}, recentPasskey = false) =>
  combined(["team"], { who: "sam", level: "control", ...rest }, recentPasskey, self);

scenario("a share that needs a passkey opens nothing for a request without one", async (f) => {
  const { work, rename } = await ownRequests(f, byTeam(false), byTeam(true, { id: "step" }, true));
  expect(await work("ask.answer", approve(await rename()))).toEqual(refusedOwn);
});

scenario("a new Room keeps that nobody approves their own request", async (f) => {
  const { sam, work } = await ownRequests(
    f,
    byTeam(false, { targetId: KITSHN_ROOM_ID, ops: ["room.create"] }),
  );
  const create = () => sam("room.create", { name: "Shed", parentRoomId: null });
  const request = approve(await create());
  const page = await (await f.fetchAs("owner", "/api/asks/" + request.askId)).json<{ effects: string[] }>();
  expect(page.effects.join()).toContain("an approval from Team, never for their own request.");
  expect(await f.op("ask.answer", request)).toMatchObject({ ok: true });
  const made = (await create()) as unknown as { data: { roomId: string } };
  const { roomId } = made.data;
  expect(identitySnapshot(f.sql).wires.filter((wire) => wire.targetId === roomId)).toMatchObject([
    { who: "sam", requirements: [{ kind: "approval", memberId: "team", self: false }] },
  ]);
  const next = approve(await sam("room.rename", { roomId, name: "Next" }));
  expect(await work("ask.answer", next)).toEqual(refusedOwn);
  // Another login would not help the agent of this person either.
  expect(await f.op("ask.answer", next, { person: "bot", passkey: false })).toEqual(refusedOwn);
  expect(await f.op("ask.answer", next)).toMatchObject({ ok: true });
});

scenario("Revoke takes the share of a new Room, and names one that changed since", async (f) => {
  const { sam } = await ownRequests(f, byTeam(false, { targetId: KITSHN_ROOM_ID, ops: ["room.create"] }));
  const shares = () =>
    identitySnapshot(f.sql).wires.filter(
      (wire) => wire.targetKind === "room" && wire.who === "sam" && wire.targetId !== KITSHN_ROOM_ID,
    );
  const made = async (name: string) => {
    const create = () => sam("room.create", { name, parentRoomId: null });
    const request = approve(await create());
    expect(await f.op("ask.answer", request)).toMatchObject({ ok: true });
    expect(await create()).toMatchObject({ ok: true });
    return request.askId;
  };
  const grants = async (askId: string, name = "ask.read", input: object = {}) => {
    const answer = await f.op(name, { askId, ...input });
    if (!answer.ok) throw new Error(JSON.stringify(answer));
    return (answer.data as unknown as { grants: { active: string[]; changed: string[]; revoked: boolean } })
      .grants;
  };
  const revoke = (askId: string) => grants(askId, "ask.answer", { answer: "revoke" });

  const first = await made("Shed");
  const [share] = shares();
  expect(await grants(first)).toMatchObject({ active: [share!.id], changed: [] });
  expect(await revoke(first)).toMatchObject({ active: [], changed: [], revoked: true });
  expect(shares()).toEqual([]);

  const second = await made("Barn");
  const [other] = shares();
  f.share(byTeam(true, { id: other!.id, targetId: other!.targetId }));
  expect(await grants(second)).toMatchObject({ active: [], changed: [other!.id] });
  expect(await revoke(second)).toMatchObject({ active: [], changed: [other!.id] });
  expect(shares()).toHaveLength(1);
});

scenario("an approval of one's own counts only while the proof that allowed it holds", async (f) => {
  const { work } = await ownRequests(f, byTeam(false), byTeam(true, { id: "step" }, true));
  const rename = (name: string, passkey: boolean) =>
    f.op("room.rename", { roomId: "garden", name }, { person: "sam", passkey });
  const approved = async (name: string) =>
    expect(await work("ask.answer", approve(await rename(name, true)))).toMatchObject({ ok: true });
  await approved("Soon");
  expect(await rename("Soon", false)).toMatchObject({ ok: true });
  await approved("Late");
  f.advance(11 * MINUTE);
  // Only the share that says no is left, so somebody else has to approve this call.
  const again = approve(await rename("Late", false));
  expect(await work("ask.answer", again)).toEqual(refusedOwn);
  expect(await f.op("ask.answer", again)).toMatchObject({ ok: true });
  expect(await rename("Late", false)).toMatchObject({ ok: true });
});

scenario("the same grant again adds no weaker share", async (f) => {
  const { work, rename } = await ownRequests(f, byTeam(false));
  const scope = { targetKind: "room", targetId: "garden", level: "control" };
  const grant = { ...scope, asks: "team", needsPasskey: false, ops: null, endsAt: null };
  const count = () => identitySnapshot(f.sql).wires.length;
  const before = count();
  expect(await f.op("wire.share", { ...grant, who: [{ memberId: "sam" }] })).toMatchObject({
    ok: true,
    data: { changeId: "0", wires: [{ wireId: "all", existing: true }] },
  });
  expect(await f.op("wire.set", { ...grant, who: "sam", wireId: null })).toMatchObject({
    ok: false,
    error: { message: "This share already exists." },
  });
  expect(count()).toBe(before);
  expect(await work("ask.answer", approve(await rename()))).toEqual(refusedOwn);
  // Another level is another share.
  expect(await f.op("wire.set", { ...grant, level: "use", who: "sam", wireId: null })).toMatchObject({
    ok: true,
  });
});

scenario(
  "access says that nobody approves their own request, where the ordinary rule enforces it",
  async (f) => {
    await ownRequests(f, byTeam(false), byTeam(true, { id: "other", level: "use" }));
    const access = await f.op("state.access", { _passive: true, roomId: "garden" }, { passkey: false });
    const summary = await f.op("state.read", {}, { passkey: false });
    if (!access.ok || !summary.ok) throw new Error("no access");
    type Shown = { id?: string; wireId?: string; asks: string | null; self?: false };
    const { wires, grants } = access.data as unknown as { wires: Shown[]; grants: Shown[] };
    const { rooms } = summary.data as unknown as { rooms: { id: string; wires: Shown[] }[] };
    const said = (shown: Shown[]) =>
      Object.fromEntries(shown.flatMap((each) => (each.asks ? [[each.wireId ?? each.id, each.self]] : [])));
    for (const shown of [wires, grants, rooms.find(({ id }) => id === "garden")!.wires])
      expect(said(shown)).toEqual({ all: false, other: undefined });
  },
);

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
scenario(
  "an owner whose share needs a passkey is sent to it to resume with combined approvals off",
  async (f) => {
    putWire(f.sql, { ...admin, needsPasskey: true });
    expect(await f.op("pause.set", { paused: true })).toMatchObject({ ok: true });
    expect(await f.op("pause.set", { paused: false }, { passkey: false })).toMatchObject({
      ok: false,
      error: { code: "passkey" },
    });
  },
);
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

/** kim pressed a prepared button of a Site, and sam has to approve it. */
async function pressWaits(f: Awaited<ReturnType<typeof fixture>>) {
  const { sql } = f;
  // The Sites of all tests share their data.
  const panel = "panel" + crypto.randomUUID().slice(0, 8);
  const button = {
    cardId: panel,
    op: "site.kv_set",
    fixedInput: { key: "lamp" },
    allowInputKeys: ["value"],
    grantedBy: "owner",
  };
  putMember(sql, { kind: "leaf", id: "kim", verifier: "person", externalId: "kim@example.com", body: {} });
  putRoom(sql, { id: "garden", name: "Garden", parentRoomId: null });
  const kv = { workload: { driver: "site" }, data: { kv: true } } as never;
  putCard(sql, card(panel, { roomId: "garden", capabilities: kv }));
  const site = { workload: { driver: "site" }, data: { ops: { lamp: button } } } as never;
  putCard(sql, card("site", { roomId: "garden", capabilities: site }));
  const [kim, sam] = ["kim" as MemberId, "sam" as MemberId];
  putWire(sql, { ...admin, id: "opens", targetKind: "card", targetId: "site", who: kim, level: "use" });
  putWire(sql, { ...admin, id: "kims", targetId: "garden", who: kim, asks: sam });
  putWire(sql, { ...admin, id: "sams", targetId: "garden", who: sam });
  const press = { id: crypto.randomUUID(), config: canonicalJson(button) };
  const person = { leafId: kim, passkey: false };
  const { progress } = (await f.map.siteOpWithReceipt("site", "lamp", person, { value: "on" }, press)) as {
    progress: { askId: string };
  };
  const written = async () => {
    const read = await f.op("site.kv_get", { cardId: panel, key: "lamp" });
    return (read as unknown as { data: { value: unknown } }).data.value === "on";
  };
  expect(await written()).toBe(false);
  return {
    written,
    yes: async () => {
      const answer = approve({ ok: false, askId: progress.askId });
      const { ok } = await f.op("ask.answer", answer, { passkey: false, person: "sam" });
      await vi.waitFor(() =>
        expect(f.sql.exec("SELECT 1 FROM run_restarts WHERE due IS NOT NULL").toArray()).toEqual([]),
      );
      return ok;
    },
  };
}
scenario("a press from before the first start ends with it, when nobody approved it yet", async (f) => {
  const press = await pressWaits(f);
  await f.turnOn();
  expect((await f.status()).state).toBe("on");
  expect([await press.yes(), await press.written()]).toEqual([false, false]);
});
scenario("a press from before the first start ends with its person, also when they come back", async (f) => {
  const press = await pressWaits(f);
  await f.turnOn();
  const gone = await f.op("member.delete", { memberId: "kim" });
  expect(gone).toMatchObject({ ok: true });
  const { changeId } = (gone as unknown as { data: { changeId: string } }).data;
  expect(await f.op("change.undo", { changeId })).toMatchObject({ ok: true });
  expect([await press.yes(), await press.written()]).toEqual([false, false]);
});

// T3 Code holds such grants on real installations, for a month at a time.
for (const approved of [false, true])
  scenario(
    `an app that ${approved ? "somebody approved" : "a person connected alone"} before stays connected through the start and "off"`,
    async (f) => {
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
      const exposures = [
        { cardId: "home", hostname: "studio.example.com", service: { kind: "port", port: 80 } },
      ];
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
      const asks = approved ? "owner" : null;
      putWire(f.sql, { ...admin, id: "sam", who: "sam", targetId: "garden", asks } as never);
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
      if (approved) {
        const review = (await f.op("client.review", { connectionId: ref.connectionId }, sam)) as {
          data: any;
        };
        const once = { duration: "once", targetScope: "card", opScope: "op" };
        const yes = { askId: review.data.askId, answer: "approve", ...once };
        expect(await f.op("ask.answer", yes)).toMatchObject({ ok: true });
      }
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
      expect(await f.set(false)).toMatchObject({ ok: true });
      expect(await f.status()).toMatchObject({ state: "off" });
      expect(await seen()).toEqual(before);
      await f.turnOn();
      expect(await seen()).toEqual(before);

      expect(await plugin("client.disconnect", ref)).toMatchObject({ ok: true });
      const after = await seen();
      expect(after.status).toMatchObject({ state: "revoked", cardIds: [], endsAt: null });
      expect(after.grants).toEqual([]);
    },
  );

describe("kitshn moves over by itself", () => {
  const DAY = 24 * 60 * MINUTE;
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

  scenario("a day after the update, with a copy first, and nobody is asked", async (f) => {
    const kept = copies();
    f.machines.set("away", null);
    putCard(f.sql, place("away"));
    await alarm(f);
    await alarm(f, DAY - 60_000);
    expect([await state(f), kept.mock.calls.length]).toEqual(["off", 0]);
    expect((await f.status()).moves).toBe(true);
    kept.mockImplementation(async () => expect(identitySwitchState(f.sql)).toBe("off"));
    await alarm(f, 2 * 60_000);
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
  scenario("no copy, no move: it says so and tries the next day", async (f) => {
    const kept = copies().mockRejectedValueOnce(new Error("no storage"));
    await alarm(f);
    await alarm(f, DAY);
    expect([await state(f), waits(f)]).toEqual([
      "off",
      "kitshn could not keep a copy of itself. Look at Settings, Copies.",
    ]);
    await alarm(f, 60 * MINUTE);
    expect(kept).toHaveBeenCalledTimes(1);
    await alarm(f, DAY);
    expect([await state(f), waits(f)]).toEqual(["starting", null]);
  });
  scenario("waits for an old machine, and names it", async (f) => {
    copies();
    f.machines.set("box", false);
    putCard(f.sql, place("box"));
    await alarm(f);
    await alarm(f, DAY);
    expect([await state(f), waits(f)]).toEqual([
      "off",
      expect.stringContaining("Update these machines first"),
    ]);
    f.machines.set("box", true);
    await alarm(f, DAY);
    expect(await state(f)).toBe("starting");
  });
  scenario("a silent Cloudflare is worth a word only after two days", async (f) => {
    copies();
    await alarm(f);
    f.live.down = true;
    await alarm(f, DAY);
    expect([await state(f), waits(f)]).toEqual(["off", null]);
    for (let day = 0; day < 2; day++) await alarm(f, DAY);
    expect(waits(f)).toEqual(expect.any(String));
    f.live.down = false;
    await alarm(f, DAY);
    expect(await state(f)).toBe("starting");
  });
  scenario("a Pause holds it up without a word", async (f) => {
    copies();
    await alarm(f);
    await f.op("pause.set", { paused: true });
    await alarm(f, DAY);
    expect([await state(f), waits(f)]).toEqual(["off", null]);
    await f.op("pause.set", { paused: false });
    await alarm(f, 60 * MINUTE);
    expect(await state(f)).toBe("starting");
  });
  scenario("never again once somebody turned it off, also in the middle of the start", async (f) => {
    copies();
    await alarm(f);
    await alarm(f, DAY);
    expect(await f.set(false)).toMatchObject({ ok: true, data: { state: "off" } });
    for (let day = 0; day < 3; day++) await alarm(f, DAY);
    expect([await state(f), moveDue(f.sql), waits(f)]).toEqual(["off", null, null]);
    expect((await f.status()).moves).toBe(false);
    // A person still can.
    await f.turnOn();
    expect(await state(f)).toBe("on");
  });
  /** As a version before the move left it. */
  const forget = (f: Awaited<ReturnType<typeof fixture>>) => deleteMeta(f.sql, MOVE_KEY);
  for (const [what, act] of [
    ["turned it off", async (f) => (await f.turnOn(), void (await f.set(false)))],
    ["cancelled the start", async (f) => (await f.set(true), void (await f.set(false)))],
  ] as [string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>][])
    for (const history of [true, false])
      scenario(
        `never where somebody ${what} before this version, ${history ? "by" : "without"} its History`,
        async (f) => {
          copies();
          await act(f);
          forget(f);
          if (!history) f.sql.exec("DELETE FROM changes");
          expect((await f.status()).moves).toBe(false);
          for (let day = 0; day < 3; day++) await alarm(f, DAY);
          expect([await state(f), moveDue(f.sql), (await f.status()).moves]).toEqual(["off", null, false]);
        },
      );
  scenario("a start that failed before this version is no no", async (f) => {
    copies();
    await f.set(true);
    f.live.session = "24h";
    await alarm(f, DRAIN_MS);
    f.live.session = "10m";
    forget(f);
    expect([await state(f), (await f.status()).moves]).toEqual(["off", true]);
    await alarm(f);
    await alarm(f, DAY);
    expect(await state(f)).toBe("starting");
  });
  scenario("History names kitshn and the installer", async (f) => {
    copies();
    await alarm(f);
    await alarm(f, DAY);
    await alarm(f, DRAIN_MS);
    offByInstaller(f.storage, "value", Date.now());
    const read = async (path: string) => (await f.fetchAs("owner", path)).json<any>();
    const { items } = await read("/api/history?category=all");
    const of = (list: any[], name: string) => list.map((each) => each[name]);
    const names = ["The installer", "kitshn", "kitshn"];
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
  for (const needsPasskey of [false, true])
    scenario(
      `an owner whose passkey does not work opens the map after the move, and gets back${needsPasskey ? " by the installer, where their share needs one" : ""}`,
      async (f) => {
        copies();
        putWire(f.sql, { ...admin, needsPasskey });
        await alarm(f);
        await alarm(f, DAY);
        await alarm(f, DRAIN_MS);
        expect(identitySwitchState(f.sql)).toBe("on");
        const map = await f.fetchAs("owner", "/api/state", { headers: { "Kitshn-Identity": "1" } });
        expect([map.status, await map.text()]).toEqual([200, expect.stringContaining('"rooms"')]);
        const input = { enabled: false, ...confirms(await f.status(true)) };
        const off = await f.op("identity.set", input, { passkey: false });
        expect(off.ok).toBe(!needsPasskey);
        if (needsPasskey) offByInstaller(f.storage, "value", Date.now());
        expect(identitySwitchState(f.sql)).toBe("off");
      },
    );
  scenario("somebody turns it on, and off for good, while the copy goes into the storage", async (f) => {
    const kept = copies();
    // Their own start keeps a copy too.
    kept.mockImplementationOnce(async () => {
      await f.set(true);
      await f.set(false);
    });
    await alarm(f);
    await alarm(f, DAY);
    expect([await state(f), moveDue(f.sql)]).toEqual(["off", null]);
  });
  scenario("a start that ends without success tries again the next day", async (f) => {
    copies();
    await alarm(f);
    await alarm(f, DAY);
    f.live.session = "24h";
    await alarm(f, DRAIN_MS);
    expect(await state(f)).toBe("off");
    f.live.session = "10m";
    await alarm(f, DAY);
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
    await alarm(f, DAY);
    expect([await state(f), kept.mock.calls.length, waits(f)]).toEqual(["starting", 0, null]);
    expect(noted(f)).toEqual({ at: expect.any(Number), bookmark: "0000-before" });
  });
  scenario("without the history of Cloudflare it moves as well, and notes nothing", async (f) => {
    copies();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    history(f, () => Promise.reject(new Error("internal error")));
    await alarm(f);
    await alarm(f, DAY);
    expect([await state(f), noted(f)]).toEqual(["starting", null]);
  });
});

describe("kitshn never moves where a person said off", () => {
  type F = Awaited<ReturnType<typeof fixture>>;
  const DAY = 24 * 60 * MINUTE;
  const kept = () => {
    vi.spyOn(Copies.prototype, "keeps", "get").mockReturnValue(true);
    return vi.spyOn(Copies.prototype, "beforeMove").mockResolvedValue();
  };
  const days = async (f: F, n = 3) => {
    await f.map.alarm();
    for (let day = 0; day < n; day++) {
      f.advance(DAY);
      await f.map.alarm();
    }
    return identitySwitchState(f.sql);
  };
  /** As a version left it that did not know of the move. */
  const forget = (f: F) => f.sql.exec("DELETE FROM meta WHERE key IN ('identity-move','identity-stays-off')");
  scenario("with a version from before this one", async (f) => {
    kept();
    await f.turnOn();
    await f.set(false);
    forget(f);
    expect(await days(f)).toBe("off");
  });
  scenario("as they cancelled a start with a version from before this one", async (f) => {
    kept();
    await f.set(true);
    await f.set(false);
    forget(f);
    expect(await days(f)).toBe("off");
  });
  scenario("with an older version, after this one had begun the day", async (f) => {
    kept();
    await f.map.alarm();
    const begun = getMeta(f.sql, "identity-move")!;
    await f.turnOn();
    await f.set(false);
    forget(f);
    putMeta(f.sql, "identity-move", begun);
    expect(await days(f)).toBe("off");
    expect((await f.status()).moves).toBe(false);
  });
  scenario("with the installer, before kitshn moved", async (f) => {
    kept();
    await f.map.alarm();
    offByInstaller(f.storage, "1", Date.now());
    expect(await days(f)).toBe("off");
  });
  scenario("with a call, before kitshn moved", async (f) => {
    kept();
    await f.map.alarm();
    expect(await f.set(false)).toMatchObject({ ok: true });
    expect(await days(f)).toBe("off");
  });
  scenario("before kitshn came back from a copy", async (f) => {
    kept();
    await f.turnOn();
    await f.set(false);
    // What a copy leaves out (`META_FATES`).
    for (const { key } of f.sql.exec<{ key: string }>("SELECT key FROM meta").toArray())
      if (fateOfMeta(key) === "never") f.sql.exec("DELETE FROM meta WHERE key=?", key);
    expect(await days(f)).toBe("off");
  });
  scenario("but once they turn it on by hand, that no is over", async (f) => {
    kept();
    await f.set(true);
    await f.set(false);
    await f.turnOn();
    expect(getMeta(f.sql, "identity-stays-off")).toBe("0");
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
    await step(f, DAY);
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
  scenario("the map says nothing after a person turned it on", async (f) => {
    await f.turnOn();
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
  scenario("not now, before the move: it says when, takes the no, and History has it once", async (f) => {
    await step(f);
    expect((await f.status()).movesAt).toBeGreaterThan(Date.now());
    await f.set(false);
    await f.set(false);
    expect(await f.status()).toMatchObject({ state: "off", moves: false, movesAt: null });
    expect(f.history()).toEqual(["Keeps combined approvals and trusted devices off"]);
  });
  scenario("a start that failed is no no, also once History forgot it", async (f) => {
    await step(f);
    await step(f, DAY);
    f.live.session = "24h";
    await step(f, DRAIN_MS);
    f.live.session = "10m";
    f.sql.exec("DELETE FROM changes");
    expect((await f.status()).moves).toBe(true);
    await step(f, DAY);
    expect(identitySwitchState(f.sql)).toBe("starting");
  });
  scenario(
    "an owner whose every control needs a passkey hears of it before, and it stops nothing",
    async (f) => {
      await step(f);
      expect(moveWaits(f.sql, Date.now())).toBeNull();
      putWire(f.sql, { ...admin, needsPasskey: true });
      f.sql.exec("UPDATE meta SET value='other' WHERE key='graph_revision'");
      expect(moveWaits(f.sql, Date.now())).toMatchObject({ stops: false });
      await step(f, DAY);
      expect(identitySwitchState(f.sql)).toBe("starting");
    },
  );
  scenario("the day begins at Resume after a copy came back, also for a new kitshn", async (f) => {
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
    await step(f, DAY - MINUTE);
    expect(identitySwitchState(f.sql)).toBe("off");
    await step(f, 2 * MINUTE);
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
        await step(f);
        const due = moveDue(f.sql)!;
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
    const change = (f: F, more: object) =>
      f.op("member.set", { kind: "set", memberId: "crew", ...more }, { person: "sam", passkey: false });
    const joins = (f: F) => change(f, { name: "Crew", add: ["kim"] });
    const leaves = (f: F) => change(f, { remove: ["kim"] });
    /** Five minutes before the move. A request ends after a day. */
    const almost = async (f: F) => {
      await step(f);
      await step(f, DAY - 5 * MINUTE);
    };
    const goesOver = async (f: F) => {
      await step(f, 5 * MINUTE);
      await step(f, DRAIN_MS);
      expect(identitySwitchState(f.sql)).toBe("on");
    };
    const inCrew = (f: F) =>
      loadGraph(f.sql)
        .leavesOf.get("crew" as MemberId)!
        .has("kim" as MemberId);

    scenario(
      "whoever asked for more than they hold asks again after it, and an owner says yes",
      async (f) => {
        crew(f);
        await almost(f);
        const old = await joins(f);
        await goesOver(f);
        const asked = await joins(f);
        expect(approve(asked).askId).not.toBe(approve(old).askId);
        expect(await f.op("ask.answer", approve(old))).toMatchObject({ ok: false });
        expect(inCrew(f)).toBe(false);
        expect(await f.op("ask.answer", approve(asked))).toMatchObject({ ok: true });
        expect(await joins(f)).toMatchObject({ ok: true });
        expect(inCrew(f)).toBe(true);
      },
    );
    scenario("an owner said yes before it, and the change runs after it", async (f) => {
      crew(f);
      await almost(f);
      const asked = await joins(f);
      expect(await f.op("ask.answer", approve(asked))).toMatchObject({ ok: true });
      await goesOver(f);
      expect(inCrew(f)).toBe(false);
      expect(await joins(f)).toMatchObject({ ok: true });
      expect(inCrew(f)).toBe(true);
      // The yes was for one time.
      expect(await leaves(f)).toMatchObject({ ok: true });
      expect(await joins(f)).toMatchObject({ ok: false, askId: expect.any(String) });
    });
    for (const first of ["before", "after"])
      scenario(`a person says yes ${first} it to the address of a preview`, async (f) => {
        crew(f);
        putMember(f.sql, {
          kind: "leaf",
          id: "shop",
          verifier: "repo",
          externalId: "acme/shop",
          body: { name: "acme/shop", repoId: "777" },
        });
        const wire = { id: "shop", who: "shop", targetKind: "card", targetId: "site" };
        putCard(f.sql, card("site", { roomId: "garden", capabilities: { workload: { driver: "site" } } }));
        putWire(f.sql, { ...admin, ...wire } as never);
        await almost(f);
        putWire(f.sql, {
          ...admin,
          ...wire,
          id: "zone",
          targetId: "zone-example_com",
          level: "use",
        } as never);
        const push = async (run: number, pr = 5) => {
          const caller = {
            verifier: "repo",
            externalId: "acme/shop",
            preview: false,
            passkey: false,
            oidcRepoId: "777",
            oidcActor: "owner",
            oidcOwner: "acme",
            oidcHeadRef: "feat/a",
            oidcEvent: "pull_request",
            oidcRef: `refs/pull/${pr}/merge`,
            oidcPr: pr,
            oidcRunId: String(run),
            oidcRunAttempt: "1",
          };
          const sent = await f.map.fetch(
            new Request(origin + "/op/deploy.preview_ensure", {
              method: "POST",
              headers: { "content-type": "application/json", [CALLER_HEADER]: JSON.stringify(caller) },
              body: JSON.stringify({ cardId: "site", pr, hostname: `cart-${pr}.example.com` }),
            }),
          );
          return sent.json<Answer>();
        };
        let asked = await push(1);
        const yes = async () =>
          expect(await f.op("ask.answer", approve(asked)), JSON.stringify(asked)).toMatchObject({ ok: true });
        if (first === "before") await yes();
        await goesOver(f);
        if (first === "after") {
          const old = approve(asked).askId;
          asked = await push(1);
          expect(approve(asked).askId).not.toBe(old);
          await yes();
        }
        expect(await push(1)).toMatchObject({ ok: true });
        // It holds for each push until the pull request closes, and for no other one.
        expect(await push(2)).toMatchObject({ ok: true });
        expect(await push(3)).toMatchObject({ ok: true });
        expect(await push(4, 6)).toMatchObject({ ok: false, askId: expect.any(String) });
      });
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
    /** Crew gets more than the request says, so nobody approves that by it. */
    const more = (f: F) => {
      putWire(f.sql, { ...admin, id: "more", who: "crew", targetId: "garden" } as never);
    };
    for (const when of ["said yes before it", "had not answered yet"])
      scenario(`an owner ${when}, and what it gives changed: the next request is a new one`, async (f) => {
        crew(f);
        await almost(f);
        const old = approve(await joins(f)).askId;
        if (when === "said yes before it")
          expect(await f.op("ask.answer", approve({ ok: false, askId: old }))).toMatchObject({ ok: true });
        await goesOver(f);
        more(f);
        const next = await joins(f);
        const { askId } = approve(next);
        expect(askId).not.toBe(old);
        expect(getAsk(f.sql, askId as AskId)).toBeNull();
        expect(inCrew(f)).toBe(false);
        // Nobody can approve the old one any more, and its page leads to the one that takes the place of a yes.
        const page = await (
          await f.fetchAs("owner", "/api/asks/" + old)
        ).json<{ state: string; newer: string | null }>();
        expect(page).toMatchObject({ state: "expired", newer: when === "said yes before it" ? askId : null });
        expect(await joins(f)).toMatchObject({ ok: false, askId });
        expect(await f.op("ask.answer", approve(next))).toMatchObject({ ok: true });
        expect(await joins(f)).toMatchObject({ ok: true });
        expect(inCrew(f)).toBe(true);
      });
    scenario(
      "a repeated call with one request ID finds its request before it, and asks anew after it",
      async (f) => {
        crew(f);
        await almost(f);
        const input = { kind: "set", memberId: "crew", name: "Crew", add: ["kim"] };
        const send = async (id: string) =>
          (
            await f.fetchAs("sam", "/op/member.set", {
              method: "POST",
              body: JSON.stringify(input),
              headers: { "x-kitshn-request-id": id },
            })
          ).json<Answer>();
        const [one, two] = [crypto.randomUUID(), crypto.randomUUID()];
        const old = approve(await send(one)).askId;
        expect(await send(one)).toMatchObject({ ok: false, askId: old });
        await goesOver(f);
        const asked = await send(one);
        const { askId } = approve(asked);
        expect(askId).not.toBe(old);
        expect(await send(one)).toMatchObject({ ok: false, askId });
        expect(await send(two)).toMatchObject({ ok: false, askId });
        expect(await f.op("ask.answer", approve(asked))).toMatchObject({ ok: true });
        expect(await send(one)).toMatchObject({ ok: true });
        // It ran once, and its repeat reads the same answer.
        expect(await send(one)).toMatchObject({ ok: true });
        expect(f.history().filter((each) => each.startsWith("member.set"))).toHaveLength(1);
      },
    );
    scenario(
      "a repeated call goes on with the new request, where the older one ended after it",
      async (f) => {
        crew(f);
        await almost(f);
        const input = { kind: "set", memberId: "crew", name: "Crew", add: ["kim"] };
        const id = crypto.randomUUID();
        const send = async () =>
          (
            await f.fetchAs("sam", "/op/member.set", {
              method: "POST",
              body: JSON.stringify(input),
              headers: { "x-kitshn-request-id": id },
            })
          ).json<Answer>();
        const old = approve(await send()).askId;
        await goesOver(f);
        more(f);
        const next = await send();
        expect(approve(next).askId).not.toBe(old);
        expect(await send()).toMatchObject({ ok: false, askId: approve(next).askId });
        expect(await f.op("ask.answer", approve(next))).toMatchObject({ ok: true });
        expect(await send()).toMatchObject({ ok: true });
        expect(await send()).toMatchObject({ ok: true });
        expect(inCrew(f)).toBe(true);
      },
    );
    scenario("an off after it ends a request to an owner", async (f) => {
      crew(f);
      await moves(f);
      const { askId } = approve(await joins(f));
      expect(await f.set(false)).toMatchObject({ ok: true });
      const read = await f.op("ask.read", { askId }, { person: "sam", passkey: false });
      expect(read).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("Somebody turned combined approvals off") },
      });
      expect(approve(await joins(f)).askId).not.toBe(askId);
      expect(inCrew(f)).toBe(false);
    });
    scenario("the Undo of a change from before it asks an owner where the change itself would", async (f) => {
      crew(f);
      expect(
        await f.op("member.set", { kind: "set", memberId: "crew", name: "Crew", add: ["kim"] }),
      ).toMatchObject({ ok: true });
      const gone = (await leaves(f)) as unknown as { data: { changeId: string } };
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
    scenario(
      "a share that several people approve counts before it already, and kitshn does not start it by itself",
      async (f) => {
        crew(f);
        person(f, "lee");
        await f.turnOn();
        f.share(
          combined(["owner", "lee"], { id: "pair", who: "crew", level: "control", targetId: "garden" }),
        );
        deleteWire(f.sql, "crew");
        // As after a copy came back: the share is there, and nobody turned anything off.
        f.sql.exec("DELETE FROM changes");
        deleteMeta(f.sql, IDENTITY_SWITCH_KEY);
        deleteMeta(f.sql, "identity-stays-off");
        deleteMeta(f.sql, MOVE_KEY);
        f.sql.exec("UPDATE meta SET value='other' WHERE key='graph_revision'");
        expect(await f.status()).toMatchObject({ state: "off", moves: false, suspendedWires: 1 });
        const asked = await joins(f);
        expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
        expect(inCrew(f)).toBe(false);
        // And kitshn never starts such a share by itself. A person does.
        await step(f);
        for (let day = 0; day < 3; day++) {
          await step(f, DAY);
          await step(f, DRAIN_MS);
        }
        expect(identitySwitchState(f.sql)).toBe("off");
        expect(moveWaits(f.sql, Date.now())).toEqual({
          stops: true,
          text: 'These shares came back with a copy, need several approvals and give nothing now: "Crew in Garden". kitshn does not start them by itself. If they are right, turn on combined approvals in Settings.',
        });
        await f.turnOn();
        expect(await f.status()).toMatchObject({ state: "on" });
      },
    );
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
    await f.map.alarm();
    f.sql.exec(
      "CREATE TRIGGER full BEFORE INSERT ON meta WHEN NEW.key='identity-switch' BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    f.advance(DAY);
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
    f.advance(DAY);
    await f.map.alarm();
    f.live.session = "24h";
    f.advance(DRAIN_MS);
    await f.map.alarm();
    expect(identitySwitchState(f.sql)).toBe("off");
    expect(moveWaits(f.sql, Date.now())?.text).toContain("installer");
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
      expect((await f.set(true)).ok).toBe(!stops);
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
      await f.set(false);
      expect(await held(f)).toBe(stops);
      expect((await f.set(true)).ok).toBe(!stops);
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
  scenario("an agent that may only ask to turn it on reads no name of a share", async (f) => {
    garden(f);
    asks(f, "helper", { who: "lee" });
    putWire(f.sql, { ...admin, id: "bots", who: "bot" as MemberId, asks: "owner" as MemberId });
    changed(f);
    const refused = await f.op("identity.set", { enabled: true }, { person: "bot", passkey: false });
    expect(JSON.stringify(refused)).toContain("No person can approve what some shares ask for.");
    expect(JSON.stringify(refused)).not.toContain("Garden");
    expect(JSON.stringify(await f.set(true))).toContain("lee in Garden");
  });
  scenario("nor when such a share comes after the yes to its request", async (f) => {
    garden(f);
    putWire(f.sql, { ...admin, id: "bots", who: "bot" as MemberId, asks: "owner" as MemberId });
    changed(f);
    const turn = () => f.op("identity.set", { enabled: true }, { person: "bot", passkey: false });
    expect(await f.op("ask.answer", approve(await turn()))).toMatchObject({ ok: true });
    asks(f, "helper", { who: "lee" });
    changed(f);
    const refused = JSON.stringify(await turn());
    expect(refused).toContain("No person can approve what some shares ask for.");
    expect(refused).not.toContain("Garden");
    expect(identitySwitchState(f.sql)).toBe("off");
  });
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
      const waits = { stops: true, text: text('"bot in Garden"') };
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
    expect(await f.set(true)).toMatchObject({ ok: true });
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
    expect((await f.set(true)).ok).toBe(false);
    f.live.mfa = { session_duration: "24h" };
    f.advance(MINUTE);
    expect(codes(await f.status())).toEqual([]);
    f.advance(1000);
    expect(await f.set(true)).toMatchObject({ ok: true });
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
  scenario(
    "a Pause and turning combined approvals off need no passkey, and Health goes on to say why",
    async (f) => {
      await garden(f);
      f.live.mfa = ON;
      f.advance(MINUTE);
      expect(await f.op("pause.set", { paused: true })).toMatchObject({ ok: true });
      expect(await f.set(false)).toMatchObject({ ok: true, data: { state: "off" } });
      expect(await health(f)).toContain("Use identity provider MFA");
    },
  );
  for (const before of [true, false])
    scenario(
      `a login from while it was on proves nothing later, with the approvals ${before ? "from before" : "of now"}`,
      async (f) => {
        if (before) byPasskey(f);
        else await garden(f);
        f.live.mfa = ON;
        f.advance(MINUTE);
        expect((await mine(f)).ok).toBe(false);
        f.advance(MINUTE);
        // kitshn finds it off with this very login, which may be from before.
        f.live.mfa = undefined;
        const wait = { code: "refused", message: expect.stringContaining("Wait until ten minutes after") };
        expect(await mine(f)).toMatchObject({ ok: false, error: wait });
        f.advance(90_000);
        expect(await mine(f, 100)).toMatchObject({ ok: false, error: wait });
        expect(getRoom(f.sql, "garden")!.name).toBe("Garden");
        expect(await mine(f, 30)).toMatchObject({ ok: true });
      },
    );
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
