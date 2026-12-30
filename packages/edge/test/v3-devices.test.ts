import "./old-approvals.ts";
import { runInDurableObject } from "cloudflare:test";
import { KITSHN_ROOM_ID } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import {
  addMemberEdge,
  getMember,
  membersOf,
  putCard,
  putMember,
  putMeta,
  putRoom,
  putWire,
  type Wire,
} from "../src/v3/db/store.ts";
import { DEVICE_INVITE_KIND, DEVICE_INVITE_TTL_MS } from "../src/v3/kernel/devices.ts";
import { sha256Hex } from "../src/v3/shared/sha256.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";
import { inDb, stub, testEnv } from "./kernel.ts";
import { card } from "../src/v3/db/testkit.ts";

/** K-1601, K-1617: device invites, the public `POST /join/device`, `GET /device/machines` and `device.revoke`. */

type Identity = { verifier: string; externalId: string };
const ana: Identity = { verifier: "person", externalId: "ana@example.com" };
const bob: Identity = { verifier: "person", externalId: "bob@example.com" };
const deviceOf = (clientId: string): Identity => ({ verifier: "token", externalId: clientId });

const wire = (id: string, fields: Partial<Wire>): Wire => ({
  id,
  targetKind: "room",
  targetId: "team",
  who: "ana",
  level: "view",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});

/**
 * ana owns admin and is in the set `ana-devices`, which views `team` and uses the card `t3-a`. The machine `mac` runs
 * `t3-a` (team, with an address), `t3-b` (lab, unreached), `no-address` (team, no address) and `scoped` (a room whose
 * only Wire names ops). `edge-file` in team has an address but no machine. bob is in no set and owns nothing.
 */
async function seed() {
  const name = crypto.randomUUID();
  await inDb(name, (sql) => {
    for (const id of ["owner", "team", "lab", "scoped-room"])
      putRoom(sql, { id, parentRoomId: null, name: id });
    putCard(sql, card("mac", { name: "Mac", capabilities: { place: {} } }));
    const placed = (id: string, roomId: string, body: Record<string, string>) =>
      putCard(sql, card(id, { roomId, placeId: "mac", capabilities: { "external:t3": body } }));
    placed("t3-a", "team", { hostname: "t3-a.example.com" });
    placed("t3-b", "lab", { hostname: "t3-b.example.com" });
    placed("no-address", "team", {});
    placed("scoped", "scoped-room", { hostname: "scoped.example.com" });
    putCard(
      sql,
      card("edge-file", {
        roomId: "team",
        capabilities: { workload: { driver: "site", hostname: "file.example.com" } },
      }),
    );
    for (const [id, who] of [
      ["ana", ana],
      ["bob", bob],
    ] as const)
      putMember(sql, {
        id,
        kind: "leaf",
        verifier: who.verifier,
        externalId: who.externalId,
        body: { name: id },
      });
    putMember(sql, {
      id: "ana-devices",
      kind: "set",
      body: { name: "Ana" },
    });
    addMemberEdge(sql, "ana-devices", "ana");
    putMember(sql, { id: "guests", kind: "set", body: { name: "Guests" } });
    putWire(sql, wire("w-owner", { targetKind: "room", targetId: KITSHN_ROOM_ID, level: "control" }));
    putWire(sql, wire("w-team", { who: "ana-devices" }));
    putWire(sql, wire("w-t3a", { targetKind: "card", targetId: "t3-a", who: "ana-devices", level: "use" }));
    putWire(sql, wire("w-scoped", { targetId: "scoped-room", who: "ana-devices", ops: ["t3.open"] }));
  });
  return name;
}

const call = (object: string, who: Identity | null, path: string, init: RequestInit = {}) =>
  worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...init,
      headers: {
        [TEST_OBJECT_HEADER]: object,
        ...(who === null ? {} : { [TEST_IDENTITY_HEADER]: JSON.stringify({ passkeyApp: false, ...who }) }),
        ...Object.fromEntries(new Headers(init.headers)),
      },
    }),
    testEnv,
  );

interface OpAnswer {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
}
async function op(object: string, who: Identity, name: string, input: unknown) {
  const response = await call(object, who, `/op/${name}`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  return { status: response.status, body: (await response.json()) as OpAnswer };
}

async function redeem(object: string, body: unknown) {
  const response = await call(object, null, "/join/device", { method: "POST", body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function machines(object: string, who: Identity) {
  const response = await call(object, who, "/device/machines");
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function invite(object: string, input: unknown = { name: "Pixel" }) {
  const { status, body } = await op(object, ana, "device.invite", input);
  expect(status, JSON.stringify(body)).toBe(200);
  return body.data as { code: string; link: string; memberSetId: string | null; expiresAt: number };
}

/**
 * What kitshn changed in the Cloudflare account. A join also owes a reconciler run, whose alarm looks up the session
 * relay token (a GET) at any moment, so a list of all calls depends on timing.
 */
const accountWrites = (object: string) =>
  runInDurableObject(stub(object), (instance) =>
    instance.account.calls.filter((call) => !call.startsWith("GET ")),
  );

describe("device invites (K-1601)", () => {
  it("lets an owner make a 15-minute invite into their own set, and keeps only the hash of the code", async () => {
    const object = await seed();
    const before = Date.now();
    const made = await invite(object);
    expect(made.code).toMatch(/^[0-9a-f]{32}$/);
    expect(made.link).toBe(`https://kit.example.com/join/device#code=${made.code}`);
    expect(made.memberSetId).toBe("ana-devices");
    expect(made.expiresAt).toBeGreaterThanOrEqual(before + DEVICE_INVITE_TTL_MS);
    expect(made.expiresAt).toBeLessThanOrEqual(Date.now() + DEVICE_INVITE_TTL_MS);
    const rows = await inDb(object, (sql) =>
      sql
        .exec<{ scope_key: string; blob: ArrayBuffer }>(
          "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
          DEVICE_INVITE_KIND,
        )
        .toArray()
        .map((row) => ({ key: row.scope_key, text: new TextDecoder().decode(row.blob) })),
    );
    expect(rows.map((row) => row.key)).toEqual([await sha256Hex(made.code)]);
    expect(rows[0]?.text).not.toContain(made.code);
  });

  it("lets no device into a group that got more than whoever made the invite holds", async () => {
    const object = await seed();
    const holds = { targetId: KITSHN_ROOM_ID, who: "bob", level: "control", ops: ["device.invite"] } as const;
    await inDb(object, (sql) => putWire(sql, wire("w-bob", holds)));
    const code = async () => {
      const made = await op(object, bob, "device.invite", { name: "Pixel", memberSetId: "guests" });
      expect(made.status, JSON.stringify(made.body)).toBe(200);
      return made.body.data!["code"] as string;
    };
    const [first, second] = [await code(), await code()];
    expect((await redeem(object, { code: first })).status).toBe(200);
    await inDb(object, (sql) => putWire(sql, wire("w-guests", { who: "guests" })));
    const late = await redeem(object, { code: second });
    expect([late.status, late.body["error"]]).toEqual([410, "This invite ended. Ask for a new one."]);
  });

  it("remembers whether whoever made the invite used their passkey", async () => {
    const object = await seed();
    const all = { targetId: KITSHN_ROOM_ID, who: "bob", level: "control" } as const;
    await inDb(object, (sql) => {
      putWire(sql, wire("w-bob", { ...all, ops: ["device.invite"] }));
      putWire(sql, wire("w-bob-all", { ...all, needsPasskey: true }));
    });
    const code = async (passkey: boolean) => {
      const invite = { name: "Pixel", memberSetId: "guests" };
      const who = passkey ? { ...bob, passkeyApp: true } : bob;
      const made = await op(object, who, (passkey ? "passkey/" : "") + "device.invite", invite);
      expect(made.status, JSON.stringify(made.body)).toBe(200);
      return made.body.data!["code"] as string;
    };
    const [without, proved] = [await code(false), await code(true)];
    await inDb(object, (sql) => putWire(sql, wire("w-guests", { who: "guests" })));
    expect((await redeem(object, { code: without })).status).toBe(410);
    expect((await redeem(object, { code: proved })).status).toBe(200);
  });

  it("refuses an invite from a caller without control on admin, and a bad Member set", async () => {
    const object = await seed();
    const refused = await op(object, bob, "device.invite", { name: "Pixel" });
    expect(refused.status).toBe(403);
    expect(refused.body.error?.code).toBe("refused");
    expect(
      (await op(object, ana, "device.invite", { name: "Pixel", memberSetId: "nope" })).body.error?.code,
    ).toBe("not-found");
    expect(
      (await op(object, ana, "device.invite", { name: "Pixel", memberSetId: "bob" })).body.error?.code,
    ).toBe("invalid");
    // In two sets, the inviter names one.
    await inDb(object, (sql) => addMemberEdge(sql, "guests", "ana"));
    expect((await op(object, ana, "device.invite", { name: "Pixel" })).body.error?.code).toBe("invalid");
    expect((await invite(object, { name: "Pixel", memberSetId: "guests" })).memberSetId).toBe("guests");
  });

  describe("with an approval", () => {
    const agent: Identity = { verifier: "token", externalId: "agent.access" };
    const once = { answer: "approve", targetScope: "room", opScope: "op", duration: "once" };
    /** The agent asks ana for everything on kitshn. The set with the harmless name holds bob and controls kitshn. */
    async function asking() {
      const object = await seed();
      await inDb(object, (sql) => {
        putMember(sql, {
          id: "agent",
          kind: "leaf",
          verifier: agent.verifier,
          externalId: agent.externalId,
          body: { name: "Claude" },
        });
        putMember(sql, { id: "agents", kind: "set", body: { name: "Agents" } });
        addMemberEdge(sql, "agents", "agent");
        putMember(sql, { id: "bob-all", kind: "identity", body: { name: "Bob" } });
        addMemberEdge(sql, "bob-all", "bob");
        putMember(sql, { id: "helpers", kind: "set", body: { name: "Helpers" } });
        addMemberEdge(sql, "helpers", "bob-all");
        const everything = { targetId: KITSHN_ROOM_ID, level: "control" } as const;
        putWire(sql, wire("w-helpers", { ...everything, who: "helpers" }));
        putWire(sql, wire("w-agents", { ...everything, who: "agents", asks: "ana" }));
      });
      return object;
    }
    const ask = async (object: string, name: string, input: unknown) => {
      const { status, body } = await op(object, agent, name, input);
      expect(status, JSON.stringify(body)).toBe(202);
      const { askId } = body as unknown as { askId: string };
      const { data } = (await op(object, ana, "ask.read", { askId })).body;
      return { askId, text: data?.text, effects: data?.effects as string[], decision: data?.decision };
    };
    const FULL = '"My phone" can then do everything here.';
    const AS_BOB = '"My phone" then acts as Bob.';

    it.each([
      ["a set that controls kitshn", { memberSetId: "helpers" }, [FULL], "Helpers"],
      ["an identity in such a set", { identityId: "bob-all" }, [FULL, AS_BOB], "Bob"],
      ["both", { identityId: "bob-all", memberSetId: "guests" }, [FULL, AS_BOB], "Bob, Guests"],
      ["a set with nothing", { memberSetId: "guests" }, ['"My phone" gets nothing yet.'], "Guests"],
      [
        "the set of the caller, which must ask",
        {},
        ['"My phone" can then ask to do everything here.'],
        "Agents",
      ],
    ])("says whose access the device gets: %s", async (_, home, first, homes) => {
      const object = await asking();
      const { text, effects } = await ask(object, "device.invite", { name: "My phone", ...home });
      expect(text).toBe('add the device "My phone"');
      expect(effects.slice(0, first.length)).toEqual(first);
      expect(effects).toEqual(
        expect.arrayContaining([
          "Claude gets the link and can use it instead. It works once, for 15 minutes.",
          `It can always do what ${homes} can.`,
        ]),
      );
    });

    it("needs a new look when the group gets full control after the request or after the answer", async () => {
      const everything = { who: "guests", targetId: KITSHN_ROOM_ID, level: "control" } as const;
      const input = { name: "My phone", memberSetId: "guests" };
      const grow = (object: string) => inDb(object, (sql) => putWire(sql, wire("w-guests", everything)));

      const before = await asking();
      const open = await ask(before, "device.invite", input);
      await grow(before);
      expect((await op(before, ana, "ask.answer", { askId: open.askId, ...once })).body.ok).toBe(false);

      const after = await asking();
      const approved = await ask(after, "device.invite", input);
      expect((await op(after, ana, "ask.answer", { askId: approved.askId, ...once })).body.ok).toBe(true);
      await grow(after);
      const again = await ask(after, "device.invite", input);
      expect(again.askId).not.toBe(approved.askId);
      expect(again.effects[0]).toBe(FULL);
    });

    it("counts for one invite", async () => {
      const object = await asking();
      const input = { name: "My phone", memberSetId: "helpers" };
      const { askId } = await ask(object, "device.invite", input);
      const longer = await op(object, ana, "ask.answer", { askId, ...once, duration: "1h" });
      expect(longer.body.ok).toBe(false);
      expect((await op(object, ana, "ask.answer", { askId, ...once })).body.ok).toBe(true);
      expect((await op(object, agent, "device.invite", input)).body.data?.memberSetName).toBe("Helpers");
      expect((await op(object, agent, "device.invite", input)).status).toBe(202);
    });

    it("names the group and the account without an address", async () => {
      const object = await asking();
      await inDb(object, (sql) => {
        putMember(sql, { id: "helpers", kind: "set", body: { name: "Helpers of ana@example.com" } });
        putMember(sql, { id: "bob-all", kind: "identity", body: { name: "bob@example.com" } });
      });
      const input = { name: "My phone", memberSetId: "helpers", identityId: "bob-all" };
      const { askId } = await ask(object, "device.invite", input);
      expect((await op(object, ana, "ask.answer", { askId, ...once })).body.ok).toBe(true);
      expect((await op(object, agent, "device.invite", input)).body.data).toMatchObject({
        memberSetName: "Helpers of ana",
        identityName: "bob",
      });
    });

    it("asks nobody about a group that does not exist", async () => {
      const object = await asking();
      const refused = await op(object, agent, "device.invite", { name: "My phone", memberSetId: "nope" });
      expect(refused.body.error?.code).toBe("not-found");
      expect(await inDb(object, (sql) => sql.exec("SELECT id FROM asks").toArray())).toEqual([]);
    });

    it("says which device a removal takes away", async () => {
      const object = await asking();
      const { effects } = await ask(object, "device.revoke", { memberId: "agent" });
      expect(effects).toContainEqual(expect.stringMatching(/^Claude loses: /));
    });
  });

  it("trades a code once for a token leaf in the set, and answers in the kitshn 2 shape", async () => {
    const object = await seed();
    const { code } = await invite(object);
    const joined = await redeem(object, { code, device: "Pixel 9" });
    expect(joined.status, JSON.stringify(joined.body)).toBe(200);
    expect(joined.body).toMatchObject({
      clientId: "client-1.access",
      name: "Pixel",
      actor: { id: "ana-devices", name: "Ana" },
      serviceToken: { clientId: "client-1.access", clientSecret: "secret-1" },
      machinesUrl: "https://kit.example.com/device/machines",
      machines: [
        {
          id: "mac",
          name: "Mac",
          origin: "https://t3-a.example.com",
          card: "t3-a",
          capabilities: ["external:t3"],
          level: "use",
          online: false,
        },
      ],
    });
    const leafId = joined.body["memberId"] as string;
    const stored = await inDb(object, (sql) => ({
      leaf: getMember(sql, leafId),
      set: membersOf(sql, "ana-devices"),
      change: sql.exec<{ summary: string; member: string }>("SELECT summary, member FROM changes").toArray(),
    }));
    expect(stored.leaf).toMatchObject({
      kind: "leaf",
      verifier: "token",
      externalId: "client-1.access",
      body: { name: "Pixel", serviceTokenId: "st-1", device: true },
    });
    expect(stored.set).toContain(leafId);
    expect(stored.change).toEqual([
      { summary: "device.join Pixel in Ana (the app says: Pixel 9)", member: "ana" },
    ]);
    expect(await accountWrites(object)).toEqual(["POST /accounts/acct/access/service_tokens"]);

    const replay = await redeem(object, { code });
    expect(replay.status).toBe(404);
    expect(await accountWrites(object)).toHaveLength(1);
  });

  it("refuses a malformed, an unknown and an expired code, and waits during a pause", async () => {
    const object = await seed();
    expect((await redeem(object, { code: "not-hex" })).status).toBe(400);
    expect((await redeem(object, null)).status).toBe(400);
    expect((await redeem(object, { code: "0".repeat(32) })).status).toBe(404);

    const { code } = await invite(object);
    await inDb(object, (sql) => putMeta(sql, "pause_mode", "pause"));
    expect((await redeem(object, { code })).status).toBe(423);
    await inDb(object, (sql) => putMeta(sql, "pause_mode", "off"));

    const hash = await sha256Hex(code);
    await inDb(object, (sql) => {
      const [row] = sql
        .exec<{ blob: ArrayBuffer }>(
          "SELECT blob FROM plugin_kv WHERE plugin_kind = ? AND scope_key = ?",
          DEVICE_INVITE_KIND,
          hash,
        )
        .toArray();
      const record = JSON.parse(new TextDecoder().decode(row?.blob)) as Record<string, unknown>;
      sql.exec(
        "UPDATE plugin_kv SET blob = ? WHERE plugin_kind = ? AND scope_key = ?",
        new TextEncoder().encode(JSON.stringify({ ...record, expiresAt: Date.now() - 1 })).buffer,
        DEVICE_INVITE_KIND,
        hash,
      );
    });
    expect((await redeem(object, { code })).status).toBe(410);
    // The expired row is gone, so the code reads as unknown.
    expect((await redeem(object, { code })).status).toBe(404);
    expect(await accountWrites(object)).toEqual([]);
  });

  it("lists only placed cards with an address that the token reaches through Access", async () => {
    const object = await seed();
    const joined = await redeem(object, { code: (await invite(object)).code });
    const device = deviceOf(joined.body["clientId"] as string);
    const listed = await machines(object, device);
    expect(listed.status).toBe(200);
    expect((listed.body["machines"] as { card: string }[]).map((each) => each.card)).toEqual(["t3-a"]);
    // A card in `lab` turns up once the set views `lab` too.
    await inDb(object, (sql) => putWire(sql, wire("w-lab", { targetId: "lab", who: "ana-devices" })));
    expect(
      ((await machines(object, device)).body["machines"] as { card: string }[]).map((each) => each.card),
    ).toEqual(["t3-a", "t3-b"]);
    // A person reads the map, and an unknown token reaches nothing.
    expect((await machines(object, ana)).status).toBe(403);
    expect((await machines(object, deviceOf("stranger.access"))).status).toBe(403);
  });

  it("revokes a device token: its leaf, its set edge and its service token go", async () => {
    const object = await seed();
    const joined = await redeem(object, { code: (await invite(object)).code });
    const leafId = joined.body["memberId"] as string;
    const device = deviceOf(joined.body["clientId"] as string);

    expect((await op(object, bob, "device.revoke", { memberId: leafId })).status).toBe(403);
    expect((await op(object, ana, "device.revoke", { memberId: "ana" })).body.error?.code).toBe("invalid");

    const revoked = await op(object, ana, "device.revoke", { memberId: leafId });
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    expect(revoked.body.data?.["serviceTokenDeleted"]).toBe(true);
    expect(await accountWrites(object)).toContain("DELETE /accounts/acct/access/service_tokens/st-1");
    expect(await inDb(object, (sql) => [getMember(sql, leafId), membersOf(sql, "ana-devices")])).toEqual([
      null,
      ["ana"],
    ]);
    expect((await machines(object, device)).status).toBe(403);
  });

  it("pairs a device into an identity: the token joins it, reaches its Wires, and leaves it on revoke", async () => {
    const object = await seed();
    // `ana-me` is ana's identity. Its Wire reaches the card t3-b, which the set `ana-devices` does not reach.
    await inDb(object, (sql) => {
      putMember(sql, { id: "ana-me", kind: "identity", body: { name: "Ana herself" } });
      addMemberEdge(sql, "ana-me", "ana");
      putWire(sql, wire("w-t3b", { targetKind: "card", targetId: "t3-b", who: "ana-me" }));
    });
    expect(
      (await op(object, ana, "device.invite", { name: "Pixel", identityId: "nope" })).body.error?.code,
    ).toBe("not-found");
    expect(
      (await op(object, ana, "device.invite", { name: "Pixel", identityId: "ana-devices" })).body.error?.code,
    ).toBe("invalid");

    const made = await invite(object, { name: "Pixel", identityId: "ana-me" });
    expect(made).toMatchObject({ memberSetId: null, identityId: "ana-me", identityName: "Ana herself" });
    const joined = await redeem(object, { code: made.code });
    expect(joined.status, JSON.stringify(joined.body)).toBe(200);
    expect(joined.body["actor"]).toEqual({ id: "ana-me", name: "Ana herself" });
    expect((joined.body["machines"] as { card: string }[]).map((machine) => machine.card)).toEqual(["t3-b"]);
    const leafId = joined.body["memberId"] as string;
    expect(await inDb(object, (sql) => [membersOf(sql, "ana-me"), membersOf(sql, "ana-devices")])).toEqual([
      ["ana", leafId].toSorted(),
      ["ana"],
    ]);

    // An identity and a set together: the token joins both.
    const both = await invite(object, { name: "Tablet", identityId: "ana-me", memberSetId: "guests" });
    const tablet = (await redeem(object, { code: both.code })).body["memberId"] as string;
    expect(
      await inDb(object, (sql) => [membersOf(sql, "ana-me").includes(tablet), membersOf(sql, "guests")]),
    ).toEqual([true, [tablet]]);

    expect((await op(object, ana, "device.revoke", { memberId: leafId })).status).toBe(200);
    expect(await inDb(object, (sql) => membersOf(sql, "ana-me"))).toEqual(["ana", tablet].toSorted());
  });

  it("refuses invites and redeems while the /device Access app is missing, and keeps the code", async () => {
    const object = await seed();
    const { code } = await invite(object);
    const deviceApp = (on: boolean) =>
      runInDurableObject(stub(object), (instance) => {
        instance.hasDeviceApp = on;
      });
    await deviceApp(false);
    const refused = await op(object, ana, "device.invite", { name: "Pixel" });
    expect(refused.body.error?.message).toContain("Run the bootstrap again");
    const redeemed = await redeem(object, { code });
    expect([redeemed.status, redeemed.body["error"]]).toEqual([
      503,
      "Run the bootstrap again to turn on the device list.",
    ]);
    expect(await accountWrites(object)).toEqual([]);
    await deviceApp(true);
    expect((await redeem(object, { code })).status).toBe(200);
  });

  it("puts the code back when Cloudflare makes no token, and drops the token when the set is gone", async () => {
    const object = await seed();
    const { code } = await invite(object);
    await runInDurableObject(stub(object), (instance) => {
      instance.account.fail = "service_tokens";
    });
    expect((await redeem(object, { code })).status).toBe(502);
    await runInDurableObject(stub(object), (instance) => {
      instance.account.fail = null;
    });
    expect((await redeem(object, { code })).status).toBe(200);

    const gone = await invite(object, { name: "Tablet", memberSetId: "guests" });
    await inDb(object, (sql) => sql.exec("DELETE FROM members WHERE id = ?", "guests"));
    expect((await redeem(object, { code: gone.code })).status).toBe(410);
    // The reconciler run that the join owes, before the comparison: its lookup is no part of the join.
    await runInDurableObject(stub(object), async (instance) => {
      await instance.alarm();
      expect(instance.account.calls).toContain(
        "GET /accounts/acct/access/service_tokens?name=kitshn%20sessions%20proxy",
      );
    });
    expect(await accountWrites(object)).toEqual([
      "POST /accounts/acct/access/service_tokens",
      "POST /accounts/acct/access/service_tokens",
      "POST /accounts/acct/access/service_tokens",
      "DELETE /accounts/acct/access/service_tokens/st-2",
    ]);
    expect((await redeem(object, { code: gone.code })).status).toBe(404);
  });

  it("keeps the device mark through a rename, and an undo of the revoke names no dead token", async () => {
    const object = await seed();
    const joined = await redeem(object, { code: (await invite(object)).code });
    const leafId = joined.body["memberId"] as string;
    const renamed = await op(object, ana, "member.set", {
      memberId: leafId,
      name: "Phone",
      kind: "leaf",
      verifier: "token",
      externalId: joined.body["clientId"],
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect((await inDb(object, (sql) => getMember(sql, leafId)))?.body).toEqual({
      name: "Phone",
      serviceTokenId: "st-1",
      device: true,
    });

    const revoked = await op(object, ana, "device.revoke", { memberId: leafId });
    expect(revoked.body.data?.["serviceTokenDeleted"]).toBe(true);
    const undone = await op(object, ana, "change.undo", { changeId: revoked.body.data?.["changeId"] });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    const restored = await inDb(object, (sql) => [
      getMember(sql, leafId)?.body,
      membersOf(sql, "ana-devices"),
    ]);
    expect(restored).toEqual([{ name: "Phone", device: true }, ["ana", leafId].sort()]);
  });
});
