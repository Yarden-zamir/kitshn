import { KERNEL_SETS } from "@kitshn/core";
import { beforeEach, describe, expect, it } from "vitest";
import { putCard } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { accessToken, strangerKeys, stubAccessCerts } from "./access.ts";
import { machine } from "./machine.ts";
import { app, asMachine, get, jwt, reach, site, sql, write } from "./machine-site.ts";
import { dev, made, op, person, wire } from "./worker.ts";

beforeEach(() => stubAccessCerts());
const active = {
  kv: true,
  state: true,
  collections: {
    open: { rules: { read: "view", create: "use", update: "author", delete: "author" } },
    own: { rules: { read: "author", create: "use", update: "author", delete: "author" } },
    mixed: {
      rules: { read: "author | control", create: "use", update: "author | control", delete: "control" },
    },
    boss: { rules: { read: "control", create: "control", update: "control", delete: "control" } },
  },
} as const;
const me = async (r: Response) => (await r.json()) as Record<string, unknown>;

describe("who counts as the machine", () => {
  it("takes the client id of a current machine only", async () => {
    const box = await machine("who-box");
    const host = "who.example.com";
    const cardId = await site(host, active);
    await wire(cardId, box.id, "use");
    const level = async (clientId: string) => {
      const token = await jwt(host, clientId);
      const answer = await me(await get(host, "/_kitshn/me", { "cf-access-jwt-assertion": token }));
      const page = (await get(host, "/", { "cf-access-jwt-assertion": token })).status;
      return [answer["kind"], answer["level"], page];
    };
    const seen: Record<string, unknown> = {};
    seen.machine = await level("who-box.access");
    // An agent (token leaf) with its own share, and names that stand for no machine.
    const agent = await made(
      "member.set",
      { memberId: null, name: "agent", kind: "leaf", verifier: "token", externalId: "agent.access" },
      "memberId",
    );
    await wire(cardId, agent, "control");
    seen.agent = await level("agent.access");
    for (const id of ["relay.access", "who-box", "WHO-BOX.access", "everyone", "repo:acme/shop"])
      seen[id] = await level(id);
    // Connected again: a new service token and key on the same card.
    const place = (clientId: string, key: unknown) =>
      sql((sql) =>
        putCard(
          sql,
          card("who-box", {
            capabilities: { place: { machine: { clientId, ...(key ? { key } : {}) } } } as never,
          }),
        ),
      );
    const key = { kind: "public", publicKey: "x", fingerprint: "f" };
    await place("second.access", key);
    seen["old token after a new one"] = await level("who-box.access");
    seen["new token"] = await level("second.access");
    await place("second.access", null);
    seen["key revoked"] = await level("second.access");
    await place("second.access", key);
    // The Member of the machine is gone, the card is not.
    seen["before removal"] = await level("second.access");
    const removed = await op("card.delete", { cardId: "who-box" });
    seen["removed ok"] = removed.ok || removed.error;
    seen["removed"] = await level("second.access");
    const none = ["everyone", null, 403];
    expect(seen).toMatchObject({
      machine: ["place", "use", 404],
      agent: none,
      "relay.access": none,
      "who-box": none,
      everyone: none,
      "old token after a new one": none,
      "new token": ["place", "use", 404],
      "key revoked": none,
      removed: none,
    });
  });

  it("checks the audience of this address again after a kept answer", async () => {
    const box = await machine("aud-box");
    const host = "aud.example.com";
    const cardId = await site(host, active);
    await wire(cardId, box.id, "view");
    const old = { "cf-access-jwt-assertion": await jwt(host, "aud-box.access") };
    for (let i = 0; i < 3; i++) expect((await get(host, "/", old)).status).toBe(404);
    // Access made the application again, so its tag is another one.
    await app(host, "aud-new", "app-new");
    expect((await get(host, "/", old)).status).toBe(403);
    expect((await get(host, "/_kitshn/data/open", old)).status).not.toBe(200);
    const fresh = {
      "cf-access-jwt-assertion": await accessToken("aud-new", { common_name: "aud-box.access" }),
    };
    await new Promise((r) => setTimeout(r, 5500));
    expect((await get(host, "/", fresh)).status).toBe(404);
  });

  it("lets a person win, and opens nothing for what a visitor can send", async () => {
    const box = await machine("mix-box");
    const host = "mix.example.com";
    const cardId = await site(host, active);
    await wire(cardId, box.id, "use");
    await person("mix-none@example.com");
    const aud = `aud-${host}`;
    const machineToken = await jwt(host, "mix-box.access");
    const now = Math.floor(Date.now() / 1000);
    const who = async (headers: Record<string, string>, path = "/_kitshn/me") => {
      const a = await me(await get(host, path, headers));
      return [a["kind"], a["level"]];
    };
    const seen: Record<string, unknown> = {};
    const cookie = async (email: string, changes = {}) =>
      `__Host-kitshn-login-token=${await accessToken(aud, { email }, changes)}`;
    seen["person without a share + machine"] = await who({
      "cf-access-jwt-assertion": machineToken,
      cookie: await cookie("mix-none@example.com"),
    });
    seen["unknown person + machine"] = await who({
      "cf-access-jwt-assertion": machineToken,
      cookie: await cookie("nobody@example.com"),
    });
    seen["expired person + machine"] = await who({
      "cf-access-jwt-assertion": machineToken,
      cookie: await cookie("mix-none@example.com", { issuedAt: now - 9000, expiresAt: now - 600 }),
    });
    seen["expired person alone"] = await who({
      cookie: await cookie("mix-none@example.com", { issuedAt: now - 9000, expiresAt: now - 600 }),
    });
    seen["client id header"] = await who({
      "cf-access-client-id": "mix-box.access",
      "cf-access-client-secret": "x",
    });
    seen["query"] = await who({}, "/_kitshn/me?service=mix-box.access&common_name=mix-box.access");
    seen["bearer"] = await who({ authorization: `Bearer ${machineToken}`, "x-kitshn-secret": machineToken });
    seen["stranger key"] = await who({
      "cf-access-jwt-assertion": await jwt(host, "mix-box.access", { key: strangerKeys.privateKey }),
    });
    seen["other issuer"] = await who({
      "cf-access-jwt-assertion": await jwt(host, "mix-box.access", { issuer: "https://evil.example.com" }),
    });
    seen["expired machine"] = await who({
      "cf-access-jwt-assertion": await jwt(host, "mix-box.access", {
        issuedAt: now - 9000,
        expiresAt: now - 600,
      }),
    });
    seen["admin audience"] = await who({
      "cf-access-jwt-assertion": await accessToken("admin-aud", { common_name: "mix-box.access" }),
    });
    seen["connect audience"] = await who({
      "cf-access-jwt-assertion": await accessToken("connect-aud", { common_name: "mix-box.access" }),
    });
    seen["email and client id"] = await who({
      "cf-access-jwt-assertion": await accessToken(aud, {
        email: "nobody@example.com",
        common_name: "mix-box.access",
      } as never),
    });
    seen["machine in a cookie"] = await who({ cookie: `__Host-kitshn-login-token=${machineToken}` });
    // Signed out everywhere: the login counts no more, and the same request still carries the machine.
    const early = await cookie("mix-none@example.com", { issuedAt: now - 60 });
    const oldMachine = await jwt(host, "mix-box.access", { issuedAt: now - 60 });
    expect((await dev("/api/sessions/sign-out-all", { method: "POST" })).status).toBe(200);
    seen["signed-out person + machine"] = await who({
      "cf-access-jwt-assertion": machineToken,
      cookie: early,
    });
    seen["machine token from before the sign-out"] = await who({ "cf-access-jwt-assertion": oldMachine });
    for (const name of [
      "client id header",
      "query",
      "bearer",
      "stranger key",
      "other issuer",
      "expired machine",
      "admin audience",
      "connect audience",
      "email and client id",
      "expired person alone",
      "unknown person + machine",
    ])
      expect(seen[name], name).toEqual(["everyone", null]);
    expect(seen).toMatchObject({
      "person without a share + machine": ["person", null],
      "expired person + machine": ["place", "use"],
      "machine in a cookie": ["place", "use"],
      "signed-out person + machine": ["place", "use"],
      "machine token from before the sign-out": ["place", "use"],
    });
  });
});

describe("a machine gets no more than its share", () => {
  it("follows each rule for view, use and control", async () => {
    const host = "level.example.com";
    const cardId = await site(host, active);
    const owner = await person("level-ana@example.com");
    await wire(cardId, owner, "control");
    const ana = async (path: string, init: RequestInit = {}) =>
      get(
        host,
        path,
        {
          ...Object.fromEntries(new Headers(init.headers)),
          cookie: `__Host-kitshn-login-token=${await accessToken(`aud-${host}`, { email: "level-ana@example.com" })}`,
        },
        init,
      );
    const rows: Record<string, string> = {};
    for (const name of ["open", "own", "mixed", "boss"])
      rows[name] = (
        (await (await ana(`/_kitshn/data/${name}`, write(host, { by: "ana" }))).json()) as { id: string }
      ).id;
    expect((await ana("/_kitshn/kv/me/secret", write(host, "of ana", "PUT"))).status).toBe(200);
    const table: Record<string, unknown> = {};
    for (const level of ["view", "use", "control"] as const) {
      const box = await machine(`level-${level}`);
      await wire(cardId, box.id, level);
      const call = asMachine(host, box.id);
      const result: Record<string, unknown> = {};
      for (const name of Object.keys(rows)) {
        const list = await call(`/_kitshn/data/${name}`);
        const seesAna = list.status === 200 && (await list.text()).includes(rows[name]!);
        result[name] = {
          list: list.status,
          seesAna,
          read: (await call(`/_kitshn/data/${name}/${rows[name]}`)).status,
          create: (await call(`/_kitshn/data/${name}`, write(host, { by: level }))).status,
          patch: (await call(`/_kitshn/data/${name}/${rows[name]}`, write(host, { x: 1 }, "PATCH"))).status,
        };
      }
      result.anaKey = (await call("/_kitshn/kv/me/secret")).status;
      result.state = (await call("/_kitshn/state", write(host, { a: 1 }, "PUT"))).status;
      table[level] = result;
    }
    expect(table).toMatchObject({
      view: {
        open: { list: 200, create: 403, patch: 403 },
        own: { seesAna: false, read: 403, create: 403 },
        mixed: { seesAna: false, read: 403 },
        boss: { list: 403, read: 403, create: 403 },
        state: 403,
      },
      use: {
        open: { create: 201, patch: 403 },
        own: { seesAna: false, read: 403, create: 201, patch: 403 },
        mixed: { seesAna: false, read: 403, patch: 403 },
        boss: { list: 403, create: 403 },
        anaKey: 404,
        state: 200,
      },
      control: {
        own: { seesAna: false, read: 403, patch: 403 },
        mixed: { seesAna: true, read: 200, patch: 200 },
        boss: { list: 200, create: 201 },
        anaKey: 404,
      },
    });
  });

  it("gains nothing from anyone who signs in, and shares keys only inside an identity", async () => {
    const host = "anyone.example.com";
    const cardId = await site(host, active);
    const viewer = await machine("anyone-view");
    const stranger = await machine("anyone-none");
    await wire(cardId, viewer.id, "view");
    await made(
      "wire.set",
      {
        wireId: null,
        targetKind: "card",
        targetId: cardId,
        who: KERNEL_SETS.signedIn.id,
        level: "use",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      },
      "wireId",
    );
    expect(await me(await asMachine(host, viewer.id)("/_kitshn/me"))).toMatchObject({
      kind: "place",
      level: "view",
    });
    const none = await me(await asMachine(host, stranger.id)("/_kitshn/me"));
    expect(none["level"]).toBeNull();
    expect((await asMachine(host, stranger.id)("/")).status).toBe(403);
    expect((await reach(stranger)).some((p) => p.cardId === cardId)).toBe(false);

    const ana = await person("anyone-ana@example.com");
    await wire(cardId, ana, "use");
    const box = await machine("anyone-own");
    await wire(cardId, box.id, "use");
    const cookie = `__Host-kitshn-login-token=${await accessToken(`aud-${host}`, { email: "anyone-ana@example.com" })}`;
    const answer = await op("member.set", {
      memberId: null,
      name: "Ana",
      kind: "identity",
      leafIds: [ana, box.id],
    });
    expect(
      (
        await get(
          host,
          "/_kitshn/kv/me/secret",
          { ...(write(host, 1).headers as Record<string, string>), cookie },
          { method: "PUT", body: '"of ana"' },
        )
      ).status,
    ).toBe(200);
    const read = await asMachine(host, box.id)("/_kitshn/kv/me/secret");
    expect(answer.ok, JSON.stringify(answer)).toBe(true);
    // One person with several logins: the machine is one of them now.
    expect(await me(read)).toMatchObject({ value: "of ana" });
  });

  it("opens nothing for a share that asks or names operations", async () => {
    const host = "asks.example.com";
    const cardId = await site(host, active);
    const approver = await person("asks-ana@example.com");
    const seen: Record<string, unknown[]> = {};
    for (const [name, more] of Object.entries({
      passkey: { needsPasskey: true },
      approval: { asks: approver },
      ops: { ops: ["site.rows_list"] },
    })) {
      const box = await machine(`asks-${name}`);
      const set = await op("wire.set", {
        wireId: null,
        targetKind: "card",
        targetId: cardId,
        who: box.id,
        level: "control",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
        ...more,
      });
      const call = asMachine(host, box.id);
      const answer = await me(await call("/_kitshn/me"));
      seen[name] = [
        set.ok || set.error?.message,
        answer["level"],
        (await call("/")).status,
        (await call("/_kitshn/data/open", write(host, {}))).status,
        (await reach(box)).some((p) => p.cardId === cardId),
      ];
    }
    for (const each of Object.values(seen)) expect(each.slice(1)).toEqual([null, 403, 403, false]);
  });

  it("runs op buttons under the own rights of the machine", async () => {
    const host = "button.example.com";
    const target = await site("button-target.example.com", { state: true, kv: true });
    const cardId = await site(host, active);
    const configured = await op("site.configure", {
      cardId,
      active: {
        ...active,
        ops: {
          go: { cardId: target, op: "site.kv_set", fixedInput: { key: "status" }, allowInputKeys: ["value"] },
          admin: { cardId: target, op: "site.kv_set", fixedInput: { key: "status" }, level: "control" },
        },
      } as never,
    });
    expect(configured.ok, JSON.stringify(configured)).toBe(true);
    const box = await machine("button-box");
    await wire(cardId, box.id, "use");
    const call = asMachine(host, box.id);
    const press = async () => {
      const answer = await call("/_kitshn/op/go", write(host, { value: 1 }));
      return [answer.status, await me(answer)];
    };
    expect(await press()).toMatchObject([403, { error: { code: "refused" } }]);
    const own = await op("wire.set", {
      wireId: null,
      targetKind: "card",
      targetId: target,
      who: box.id,
      level: "use",
      ops: null,
      needsPasskey: false,
      asks: "owner",
      endsAt: null,
    });
    expect(own.ok, JSON.stringify(own)).toBe(true);
    expect((await call("/_kitshn/op/admin", write(host, {}))).status).toBe(403);
    expect(await press()).toMatchObject([202, { status: "ask" }]);
  });
});
