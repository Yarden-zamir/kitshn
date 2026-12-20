import { KITSHN_ROOM_ID, type RequestView } from "@kitshn/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { accessToken, stubAccessCerts } from "./access.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { getRoom, putCard, putMember, putRoom, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { beginProjectionDrain } from "../src/v3/kernel/external-projection.ts";
import type { RuntimePolicy } from "../src/v3/identity/runtime.ts";
import worker, { ProductionKitshnV3, type V3Env } from "../src/v3/worker.ts";

const settings = {
  ...(env as unknown as V3Env),
  KITSHN_HOST: "home.example.com",
  ACCESS_ADMIN_AUD: "admin",
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_PASSKEY_AUD: "step",
};
const origin = "https://" + settings.KITSHN_HOST;
const input = { roomId: "garden", name: "Orchard" };
const verification = { kind: "verification", methods: ["access-passkey"], maxAgeMs: null } as const;
const approval = { kind: "approval", memberId: "owner" };
const owner = {
  id: "admin",
  targetKind: "room",
  targetId: KITSHN_ROOM_ID,
  level: "control",
  who: "owner",
  ops: null,
  endsAt: null,
  asks: null,
  needsPasskey: false,
} as const;

async function fixture(state: DurableObjectState) {
  stubAccessCerts();
  migrateV3(state.storage, "activate-identity");
  const sql = state.storage.sql;
  beginProjectionDrain(sql, 0, true);
  for (const id of ["owner", "sam", "jo"])
    putMember(sql, { kind: "leaf", id, verifier: "person", externalId: id + "@example.com", body: {} });
  putRoom(sql, { id: "garden", name: "Garden", parentRoomId: null });
  putCard(sql, card("app"));
  putWire(sql, owner);
  sql.exec("CREATE TABLE staged(payload TEXT)");
  const flags = {
    floor: false,
    enabled: true,
    fail: false,
    writes: true,
    generation: "one",
    confirmed: true,
  };
  const runtime: RuntimePolicy = {
    enabled: () => flags.enabled,
    floors: (op) => (flags.floor && op === "room.rename" ? [verification] : []),
    keyAuthority(s, id) {
      const login = s.sql
        .exec<{ id: string }>(
          "SELECT id FROM auth_sessions WHERE member=? AND active=1 ORDER BY rowid DESC LIMIT 1",
          id,
        )
        .toArray()[0];
      return login ? s.live(login.id).authority : null;
    },
    stage(change) {
      sql.exec("INSERT INTO staged VALUES(?)", JSON.stringify(change));
      if (flags.fail) throw Error("outbox unavailable");
      return undefined;
    },
    sharing: {
      extendedWrites: () => flags.writes,
      changed(before, after, member) {
        sql.exec("INSERT INTO staged VALUES(?)", JSON.stringify([member, before.revision, after.revision]));
        if (flags.fail) throw Error("audit unavailable");
        return undefined;
      },
    },
  };
  class Integrated extends ProductionKitshnV3 {
    protected override identityActivation() {
      return {
        installation: "home",
        generation: () => flags.generation,
        passkeyPolicyConfirmed: () => flags.confirmed,
        runtime,
      };
    }
  }
  const map = new Integrated(state, settings);
  const bindings = { ...settings, KITSHN: { getByName: () => map } as unknown as V3Env["KITSHN"] };
  async function login(id: string, browser = false) {
    const email = id + "@example.com";
    const token = await accessToken("admin", { email });
    const proof = await accessToken("step", { email });
    const headers: Record<string, string> = browser ? { origin } : {};
    async function post(
      path: string,
      body: unknown = {},
      extra: Record<string, string> = {},
      withLogin = true,
    ) {
      const url = origin + (path.startsWith("/") ? path : "/api/identity/" + path);
      return worker.fetch(
        new Request(url, {
          method: "POST",
          body: JSON.stringify(body),
          headers: {
            "content-type": "application/json",
            "cf-access-jwt-assertion": path.startsWith("/op/passkey/") ? proof : token,
            ...(withLogin ? headers : {}),
            ...extra,
          },
        }),
        bindings,
      );
    }
    const r = await post("capabilities", { version: 1 });
    expect(r.status).toBe(200);
    if (browser) headers.cookie = r.headers.get("set-cookie")!.split(";")[0]!;
    else headers["Kitshn-Login"] = (await r.json<{ handle: string }>()).handle;
    const op = (name: string, body: unknown, parent?: string, request = "first") =>
      post("/op/" + name, body, {
        "Kitshn-Identity": "1",
        "x-kitshn-request-id": request,
        ...(parent ? { "x-kitshn-request-parent": parent } : {}),
      });
    const inbox = async (opened?: string) =>
      (await (await post("inbox", { opened })).json<{ requests: RequestView[] }>()).requests;
    async function action(requestId: string, action: "approve" | "verify") {
      const view = (await inbox(requestId)).find((v) => v.id === requestId)!;
      const row = view.rows.find((r) => r.actions.includes(action))!;
      return { requestId, rowId: row.id, nonce: row.nonce!, action };
    }
    const legacy = (path: string, body: unknown) => post(path, body, {}, false);
    return { post, op, inbox, action, legacy };
  }
  const admin = await login("owner");
  const snapshot = async () =>
    (await admin.post("sharing/snapshot")).json<{ revision: string; extendedWrites: boolean }>();
  async function grant(requirements: unknown[]) {
    const proposal = {
      viewer: "owner",
      revision: (await snapshot()).revision,
      requestId: crypto.randomUUID(),
      wires: [
        {
          id: crypto.randomUUID(),
          targetKind: "room",
          targetId: "garden",
          level: "control",
          who: "sam",
          ops: null,
          endsAt: null,
          requirements,
        },
      ],
    };
    const review = await admin.post("sharing/review", proposal);
    expect(review.status).toBe(200);
    const body = await review.json();
    expect(await (await admin.post("sharing/commit", body)).json()).toEqual({ state: "committed" });
    return { body, requestId: proposal.requestId };
  }
  return { sql, map, admin, login, grant, snapshot, flags, room: () => getRoom(sql, "garden")!.name };
}
function scenario(name: string, test: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  it(name, () =>
    runInDurableObject(settings.KITSHN.getByName(crypto.randomUUID()), async (_, state) =>
      test(await fixture(state)),
    ),
  );
}

scenario(
  "signed HTTP binds answers, passkey, retry and lost reply to one command",
  async ({ login, grant, admin, room, sql, flags }) => {
    const sam = await login("sam");
    const other = await login("sam", true);
    const jo = await login("jo");
    await grant([approval, verification]);
    expect(await (await sam.op("state.read", {})).json()).toMatchObject({
      ok: true,
      data: { viewer: { memberId: "sam" } },
    });
    const run = (parent?: string) => sam.op("room.rename", input, parent);
    const first = await run();
    expect(first.status).toBe(202);
    const pending = await first.json<{ askId: string; code: string }>();
    expect(pending).toMatchObject({ identityRequest: true, ok: false });
    const id = pending.askId;
    expect(await jo.inbox(id)).toEqual([]);
    const response = await admin.action(id, "approve");
    expect((await jo.post("respond", { response })).status).toBe(409);
    expect(await (await admin.post("requirements", { response })).json()).toEqual({ requirements: [] });
    expect(await (await admin.post("respond", { response })).json()).toEqual({ accepted: true });
    expect((await admin.post("respond", { response })).status).toBe(409);
    const { code } = pending;
    expect(code).toMatch(/^[0-9a-f]{8}$/);
    const verify = { purpose: "access", response: await other.action(id, "verify"), code };
    expect((await other.post("challenge", { ...verify, code: "wrong" })).status).toBe(409);
    const { nonce } = await (await other.post("challenge", verify)).json<{ nonce: string }>();
    expect(await (await other.post("/op/passkey/identity/respond", { ...verify, nonce })).json()).toEqual({
      accepted: true,
    });
    expect(await sam.inbox(id)).toMatchObject([{ state: "ready" }]);
    expect(await (await other.op("room.rename", input, id)).json()).toEqual({
      ok: false,
      identityRequest: true,
      askId: id,
    });
    expect((await run(crypto.randomUUID())).ok).toBe(false);
    expect((await sam.op("room.rename", input, id, "elsewhere")).ok).toBe(false);
    expect((await sam.op("room.rename", { ...input, name: "Wrong" }, id)).ok).toBe(false);
    flags.fail = true;
    expect((await run(id)).ok).toBe(false);
    expect(room()).toBe("Garden");
    flags.fail = false;
    expect(await (await run(id)).json()).toMatchObject({ ok: true, data: { changeId: expect.any(String) } });
    expect(room()).toBe("Orchard");
    expect(await (await run(id)).json()).toMatchObject({
      ok: false,
      receipt: { requestId: id, outcome: "confirmed" },
    });
    expect(await (await sam.op("command.status", { requestId: "first" })).json()).toMatchObject({
      ok: true,
      data: { outcome: "confirmed", result: null },
    });
    expect((await jo.op("command.status", { requestId: "first" })).ok).toBe(false);
    expect(await sam.inbox(id)).toMatchObject([{ state: "consumed" }]);
    expect(await sam.inbox()).toEqual([]);
    expect(sql.exec("SELECT * FROM request_receipts").toArray()).toHaveLength(1);
  },
);

scenario(
  "sharing uses its own pending projection and login-scoped durable status",
  async ({ login, admin, sql, snapshot, flags }) => {
    putWire(sql, { ...owner, id: "read", who: "jo", ops: ["state.read"] });
    putWire(sql, { ...owner, id: "share", targetKind: "card", targetId: "app", who: "jo", asks: "owner" });
    const jo = await login("jo");
    const sam = await login("sam");
    expect((await sam.post("sharing/snapshot")).status).toBe(409);
    flags.writes = false;
    expect((await snapshot()).extendedWrites).toBe(false);
    flags.writes = true;
    const requestId = crypto.randomUUID();
    const proposal = {
      viewer: "jo",
      revision: (await snapshot()).revision,
      requestId,
      wires: [
        {
          id: crypto.randomUUID(),
          targetKind: "card",
          targetId: "app",
          who: "sam",
          level: "use",
          endsAt: null,
          ops: null,
          requirements: [approval],
        },
      ],
    };
    const review = await (await jo.post("sharing/review", proposal)).json();
    const commit = async () =>
      (await jo.post("sharing/commit", review)).json<{ state: string; parent?: string }>();
    const pending = await commit();
    expect(pending.state).toBe("pending");
    const response = await admin.action(pending.parent!, "approve");
    expect(await (await admin.post("respond", { response })).json()).toEqual({ accepted: true });
    expect(await commit()).toEqual({ state: "committed" });
    expect(await commit()).toEqual({ state: "committed" });
    expect(await (await jo.post("sharing/status", { requestId })).json()).toEqual({ state: "committed" });
    expect(await (await (await login("jo")).post("sharing/status", { requestId })).json()).toEqual({
      state: "stale",
    });
    expect((await jo.post("sharing/status", { requestId, viewer: "jo" })).status).toBe(409);
  },
);

scenario(
  "absent opt-in, unsupported paths, stale revisions and changed membership fail closed",
  async ({ login, admin, flags, room, snapshot, sql }) => {
    const sam = await login("sam");
    expect((await admin.post("/op/room.rename", input)).status).toBe(403);
    expect((await admin.legacy("/op/room.rename", input)).status).toBe(403);
    expect((await (await login("owner", true)).post("/op/state.read", {})).status).toBe(403);
    expect(
      (await admin.post("/op/room.rename", input, { "x-kitshn-request-parent": crypto.randomUUID() })).status,
    ).toBe(403);
    expect((await admin.op("state.read", {}, crypto.randomUUID())).status).toBe(403);
    expect((await admin.op("wire.set", {})).status).toBe(403);
    expect((await admin.op("room.rename", input, crypto.randomUUID())).ok).toBe(false);
    expect(room()).toBe("Garden");
    const proposal = {
      viewer: "owner",
      revision: (await snapshot()).revision,
      requestId: crypto.randomUUID(),
      wires: [{ id: "admin", delete: true }],
    };
    expect((await admin.post("sharing/review", proposal)).status).toBe(409);
    putWire(sql, { ...owner, id: "second", who: "jo" });
    expect((await admin.post("sharing/review", proposal)).status).toBe(409);
    flags.generation = "two";
    expect((await sam.post("inbox")).status).toBe(403);
    expect((await admin.op("room.rename", input)).status).toBe(403);
  },
);

scenario(
  "step-up must belong to the approving login before explicit approval",
  async ({ login, grant, sql, admin }) => {
    const sam = await login("sam");
    const browser = await login("owner", true);
    await grant([approval]);
    putWire(sql, { ...owner, needsPasskey: true });
    const first = await sam.op("room.rename", input);
    expect(first.status).toBe(202);
    const { askId } = await first.json<{ askId: string }>();
    const response = await browser.action(askId, "approve");
    const { requirements } = await (
      await browser.post("requirements", { response })
    ).json<{ requirements: { id: string }[] }>();
    expect(requirements).toMatchObject([{ methods: ["access-passkey", "trusted-device"], maxAgeMs: 600000 }]);
    expect((await browser.post("respond", { response })).status).toBe(409);
    const challenge = { response, requirement: requirements[0]!.id, purpose: "access" };
    const { nonce } = await (await browser.post("challenge", challenge)).json<{ nonce: string }>();
    expect(
      await (await browser.post("/op/passkey/identity/respond", { ...challenge, nonce })).json(),
    ).toEqual({ accepted: true });
    expect((await admin.post("respond", { response })).status).toBe(409);
    expect(await (await browser.post("respond", { response })).json()).toEqual({ accepted: true });
    expect((await sam.op("room.rename", input, askId)).status).toBe(200);
  },
);

scenario(
  "expiry closes the parent, erases expired sharing receipts and stages dismissal",
  async ({ login, grant, sql, map, room }) => {
    const sam = await login("sam");
    await grant([verification]);
    const { askId } = await (await sam.op("room.rename", input)).json<{ askId: string }>();
    sql.exec("UPDATE request_parents SET expires_at=1,frozen=json_set(frozen,'$.expiresAt',1)");
    sql.exec("UPDATE sharing_receipts SET expires=1");
    await map.alarm();
    expect(sql.exec("SELECT closed FROM request_parents WHERE id=?", askId).one().closed).toBe("expired");
    expect(sql.exec("SELECT * FROM sharing_receipts").toArray()).toHaveLength(0);
    expect(sql.exec("SELECT payload FROM staged ORDER BY rowid DESC LIMIT 1").one().payload).toContain(
      '"dismiss":["',
    );
    expect((await sam.op("room.rename", input, askId)).ok).toBe(false);
    expect(room()).toBe("Garden");
  },
);

scenario(
  "metadata publication does not replay or project extended grants through the legacy graph",
  async ({ admin, grant }) => {
    await grant([verification]);
    expect(
      await (await admin.op("card.set_tags", { cardId: "app", tags: ["disabled"] })).json(),
    ).toMatchObject({
      ok: true,
    });
  },
);

scenario(
  "existing plain Asks remain unmarked and readable through verified dispatch",
  async ({ sql, login }) => {
    putWire(sql, { ...owner, id: "ask", who: "sam", targetId: "garden", asks: "owner" });
    const sam = await login("sam");
    const pending = await sam.op("room.rename", input);
    expect(pending.status).toBe(202);
    const result = await pending.json<{ askId: string }>();
    expect(result).not.toHaveProperty("identityRequest");
    expect((await sam.op("ask.read", { askId: result.askId })).status).toBe(200);
  },
);

scenario(
  "disabled rollout preserves legacy operations and refuses identity routes",
  async ({ admin, flags, room }) => {
    flags.enabled = false;
    expect((await admin.post("inbox")).status).toBe(404);
    expect((await admin.op("room.rename", input)).status).toBe(403);
    expect((await admin.legacy("/op/room.rename", input)).status).toBe(200);
    expect(room()).toBe("Orchard");
  },
);

scenario(
  "operation floors and live method capability survive neither opt-out nor policy drift",
  async ({ flags, admin, sql, room }) => {
    flags.floor = true;
    expect((await admin.legacy("/op/room.rename", input)).status).toBe(403);
    const first = await admin.op("room.rename", input);
    expect(first.status).toBe(202);
    const { askId } = await first.json<{ askId: string }>();
    expect(await admin.inbox(askId)).toMatchObject([{ state: "pending", rows: [{ kind: "verification" }] }]);
    flags.confirmed = false;
    expect(await admin.inbox(askId)).toMatchObject([{ state: "stale" }]);
    expect((await admin.op("room.rename", input, askId)).ok).toBe(false);
    expect(room()).toBe("Garden");
    flags.confirmed = true;
    sql.exec(
      "INSERT INTO verification_keys SELECT 'key',member,authority,'browser','{}',0,0 FROM auth_sessions WHERE member='owner'",
    );
    const methods = async () =>
      (await (await admin.post("sharing/snapshot")).json<{ methods: { id: string }[] }>()).methods;
    expect(await methods()).toHaveLength(2);
    sql.exec("UPDATE verification_keys SET revoked=1");
    expect(await methods()).toHaveLength(1);
  },
);
