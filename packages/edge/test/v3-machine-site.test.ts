import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OLD_SITE_CALL_HEADER,
  SITE_ANSWER_HEADER,
  SITE_CALL_HEADER,
  type SiteCall,
} from "@kitshn/core/active-site";
import type { CardId } from "@kitshn/core/client";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { putCard, putCfObject, putWire } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { SIGNED_OUT_KEY } from "../src/v3/kernel/content.ts";
import { EVENT_ROWS_PER_DAY } from "../src/v3/kernel/pubsub.ts";
import { secretsKey, writeSecret } from "../src/v3/kernel/secrets.ts";
import { appKey } from "../src/v3/reconcile/plan.ts";
import type { SiteDO } from "../src/v3/site/do.ts";
import { putMeta } from "../src/v3/db/store.ts";
import { accessToken, strangerKeys, stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { machine } from "./machine.ts";
import { wire as storeWire } from "./kernel.ts";
import { dev, kernel, made, op, person, upstream, v3Env, wire } from "./worker.ts";

/** `/connect/site`: what kitshn answers for a Site on a machine, through the production Worker and its kernel. */

beforeEach(() => stubAccessCerts());
afterEach(() => vi.restoreAllMocks());

const object = (cardId: string) => v3Env.SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>;
const inKernel = (change: (sql: SqlStorage) => unknown) =>
  runInDurableObject(kernel(), async (_, state) => void (await change(state.storage.sql)));

/** A private app that a hook may call, with the token that only kitshn holds. */
async function app(id: string) {
  await inKernel(async (sql) => {
    const workload = { driver: "compose", hostname: `${id}.example.com` };
    putCard(sql, card(id, { capabilities: { workload } }));
    const token = { id: `st-${id}`, clientId: `${id}.hooks`, clientSecret: `${id}-secret` };
    const key = await secretsKey(String(v3Env.KITSHN_STORES_KEY));
    await writeSecret(sql, key, `site-hook-token:${id}`, JSON.stringify(token));
  });
}
const calls = (cardId: string, more: object = {}) => ({
  target: { kind: "card", cardId, path: "/in" },
  ...more,
});

/** A Site on a machine that everybody may open, and Ana, who has two logins and may use it. */
async function site(name: string, active: object) {
  const box = await machine(`${name}-box`);
  const host = `${name}.example.com`;
  await inKernel((sql) => {
    const workload = { driver: "site", hostname: host };
    putCard(sql, card(name, { placeId: box.id, capabilities: { workload } }));
    sql.exec(
      "INSERT OR IGNORE INTO cf_objects (kind, key, desired, applied) VALUES ('access_app', ?, NULL, ?)",
      `host-app:${host}`,
      JSON.stringify({ id: `app-${host}`, aud: `aud-${host}` }),
    );
  });
  const laptop = `laptop-${name}@example.com`;
  const phone = `phone-${name}@example.com`;
  const leafIds = [await person(laptop), await person(phone)];
  const ana = await made(
    "member.set",
    { memberId: null, name: "Ana", kind: "identity", add: leafIds },
    "memberId",
  );
  await wire(name, "everyone", "view");
  await wire(name, ana, "use");
  const configured = await op("site.configure", { cardId: name, active });
  expect(configured, JSON.stringify(configured)).toMatchObject({ ok: true });
  const token = (email: string, aud = `aud-${host}`, changes = {}) => accessToken(aud, { email }, changes);
  /** A visitor of the Site, as the daemon of `from` passes them on. */
  const call = async (
    path: string,
    login: string | null,
    body: unknown = {},
    { from = box, method = "POST", cardId = name, header = SITE_CALL_HEADER } = {},
  ) => {
    const headers: Record<string, string> = {
      origin: `https://${host}`,
      "x-kitshn-requested": "1",
      "content-type": "application/json",
      ...(login === null ? {} : { cookie: `__Host-kitshn-login-token=${login}` }),
    };
    const passed: SiteCall = { cardId, url: `https://${host}/_kitshn/${path}`, method, headers };
    const response = await from.send("/connect/site", {
      method: "POST",
      headers: { [header]: btoa(JSON.stringify(passed)) },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status,
      answered: response.headers.has(SITE_ANSWER_HEADER),
      text,
      body: (text.startsWith("{") ? JSON.parse(text) : null) as Record<string, any> | null,
    };
  };
  return { box, host, ana, laptop, phone, token, call };
}

describe("a Site on a machine", () => {
  it("sends its hooks from kitshn, in the name of the person, and gives the machine no key", async () => {
    await app("ms-app");
    const seen = upstream(() => new Response("ok"));
    const board = await site("ms-hooks", {
      hooks: { now: calls("ms-app"), later: calls("ms-app", { delivery: "queue" }) },
      crons: { tick: { schedule: "*/5 * * * *", hook: "later" } },
    });
    const now = await board.call("hook/now", await board.token(board.phone), { a: 1 });
    expect(now).toMatchObject({ status: 200, answered: true, body: { status: "delivered" } });
    expect(seen[0]!.headers.get("cf-access-client-secret")).toBe("ms-app-secret");
    expect(await seen[0]!.json()).toMatchObject({
      actor: { principalId: board.ana, name: "Ana", kind: "identity" },
      cardId: "ms-hooks",
      payload: { a: 1 },
    });
    expect(await board.call("hook/now", null)).toMatchObject({ status: 401, answered: true });

    const queued = await board.call("hook/later", await board.token(board.laptop));
    expect(queued.status).toBe(202);
    await runAlarm(object("ms-hooks"));
    // The same person on another login follows the call.
    const status = await board.call(
      `delivery/${queued.body!["deliveryId"]}`,
      await board.token(board.phone),
      undefined,
      { method: "GET" },
    );
    expect(status.body).toMatchObject({ hook: "later", status: "delivered" });
    expect([now, queued, status].map(({ text }) => text).join()).not.toContain("secret");

    // The schedule is at kitshn too, so it runs while the machine is off.
    await runInDurableObject(object("ms-hooks"), (_: SiteDO, state) =>
      state.storage.sql.exec("UPDATE cron_state SET next_run_at = 1"),
    );
    const before = seen.length;
    await runAlarm(object("ms-hooks"));
    await runAlarm(object("ms-hooks"));
    expect(seen).toHaveLength(before + 1);
  });

  it("answers a machine that was not updated yet and names the call in the old way", async () => {
    const board = await site("ms-header", { state: true });
    const login = await board.token(board.laptop);
    for (const header of [SITE_CALL_HEADER, OLD_SITE_CALL_HEADER])
      expect((await board.call("hook/none", login, {}, { header })).answered, header).toBe(true);
    expect((await board.call("hook/none", login, {}, { header: "x-other" })).answered).toBe(false);
  });

  it("gives nothing to the machine of another Site, a forged login or one that ended", async () => {
    await app("ms-lock-app");
    const seen = upstream(() => new Response("ok"));
    const board = await site("ms-lock", {
      hooks: { now: calls("ms-lock-app") },
      inbound: { in: { auth: "wire", target: { kind: "kv", key: "k" } } },
      kv: true,
    });
    const other = await site("ms-lock-other", { kv: true });
    const good = await board.token(board.laptop);
    const refused = { status: 403, answered: false, text: "No Site of this machine." };
    expect(await board.call("hook/now", good, {}, { from: other.box })).toMatchObject(refused);
    const secret = (from: typeof board.box) =>
      from.send("/connect/site", {
        method: "POST",
        headers: {
          [SITE_CALL_HEADER]: btoa(
            JSON.stringify({
              cardId: "ms-lock",
              url: `https://${board.host}/_kitshn/in/in`,
              method: "POST",
              headers: {},
              webhook: { name: "in", token: "x" },
            } satisfies SiteCall),
          ),
        },
      });
    expect((await secret(other.box)).status).toBe(403);
    expect(await (await secret(board.box)).json()).toEqual({ matches: false });
    const nobody = { status: 401, answered: true, body: { error: { code: "sign-in" } } };
    for (const [why, login] of Object.entries({
      forged: await board.token(board.laptop, undefined, { key: strangerKeys.privateKey }),
      "of another Site": await other.token(board.laptop),
      "of the map": await accessToken("admin-aud", { email: board.laptop }),
      expired: await board.token(board.laptop, undefined, { expiresAt: Math.floor(Date.now() / 1000) - 60 }),
    }))
      expect(await board.call("hook/now", login), why).toMatchObject(nobody);
    expect((await board.call("hook/now", good)).status).toBe(200);
    // Its data is on the machine, and this way makes no second copy at Cloudflare.
    expect(await board.call("kv/k", good, 1, { method: "PUT" })).toMatchObject({
      status: 400,
      answered: false,
    });
    await inKernel((sql) => putMeta(sql, SIGNED_OUT_KEY, String(Date.now() + 1000)));
    expect(await board.call("hook/now", good), "after Sign out everywhere").toMatchObject(nobody);
    await inKernel((sql) => putMeta(sql, SIGNED_OUT_KEY, "0"));
    expect(seen).toHaveLength(1);
  });

  it("asks an older machine to get its update first", async () => {
    await app("ms-old-app");
    const board = await site("ms-old", { state: true });
    const daemon = await board.box.daemon("4.16.0");
    const active = { state: true, hooks: { now: calls("ms-old-app") } };
    const refused = await op("site.configure", { cardId: "ms-old", active });
    expect(refused.error?.message).toContain("gets its update of kitshn first");
    daemon.socket.close();
    await board.box.daemon(V3_PROTOCOL);
    await vi.waitFor(async () =>
      expect(await op("site.configure", { cardId: "ms-old", active })).toMatchObject({ ok: true }),
    );
  });

  it("starts the handler of a new file on the machine of the Site, and only there", async () => {
    const board = await site("ms-file", { uploads: { enabled: true } });
    const other = await site("ms-file-other", { state: true });
    const spec = (runOn: string[], subject: unknown = "ms-file") => ({
      on: "site.uploaded",
      where: { subject },
      runOn,
      handler: { kind: "command", run: 'mv "$KITSHN_FILE" ~/in' },
    });
    const elsewhere = await op("subscriptions.create", spec([other.box.id]));
    expect(elsewhere.error?.message).toContain("Set runOn to that machine");
    await made("subscriptions.create", spec([other.box.id, board.box.id]), "subscriptionId");
    // Both machines are there, and only the one with the Site hears that somebody wants its files.
    const [here, there] = [await board.box.daemon(V3_PROTOCOL), await other.box.daemon(V3_PROTOCOL)];
    expect((await here.until("events"))!["subscribed"]).toEqual(["site.uploaded"]);
    expect((await there.until("events"))!["subscribed"]).toEqual([]);
    const data = { uploadId: "u", filename: "scan.pdf", contentType: "application/pdf", sizeBytes: 4 };
    const event = { type: "site.uploaded", subject: "ms-file", id: "event-1", data };
    expect((await other.box.op("events.publish", event)).ok).toBe(false);
    // The machine keeps an event of a spent day, and knows it by the code.
    const spent = (rows: number) =>
      inKernel((sql) => putMeta(sql, `event_rows:${new Date().toISOString().slice(0, 10)}`, String(rows)));
    await spent(EVENT_ROWS_PER_DAY);
    expect((await board.box.op("events.publish", event)).error?.code).toBe("budget");
    await spent(0);
    // A lost answer: the same event again starts nothing twice.
    expect((await board.box.op("events.publish", event)).data).toMatchObject({ deliveries: 1 });
    expect((await board.box.op("events.publish", event)).ok).toBe(true);
    const claim = async (box: typeof board.box) =>
      (await box.op("deliveries.claim", { pinnedRecipes: true })).data?.["delivery"];
    expect(await claim(other.box)).toBeNull();
    expect(await claim(board.box)).toMatchObject({ event: { subject: "ms-file", data } });
    expect(await claim(board.box)).toBeNull();
  });

  it("says why a new file starts nothing when the handler belongs to its whole Room", async () => {
    const board = await site("ms-far", { uploads: { enabled: true } });
    const other = await site("ms-far-other", { state: true });
    const roomId = await made("room.create", { name: "ms-far", parentRoomId: null }, "roomId");
    const spec = (runOn: string, more: object = {}) => ({
      on: "site.uploaded",
      where: { subject: { room: roomId } },
      runOn: [runOn],
      handler: { kind: "command", run: 'mv "$KITSHN_FILE" ~/in' },
      ...more,
    });
    const why = "ms-far keeps its new files on a machine";
    const [here, there] = [await board.box.daemon(V3_PROTOCOL), await other.box.daemon(V3_PROTOCOL)];
    const subscriptionId = await made("subscriptions.create", spec(other.box.id), "subscriptionId");
    // The move is right for the Site, so it goes on and says what the handler loses.
    const moved = await op("card.move", { cardId: "ms-far", toRoomId: roomId });
    expect(moved, JSON.stringify(moved)).toMatchObject({
      ok: true,
      data: { warning: expect.stringContaining(why) },
    });
    const files = async () =>
      ((await (await dev("/api/state")).json()) as { waits: { files?: string[] } }).waits.files ?? [];
    expect(await files()).toEqual(["ms-far"]);

    // Its machine hears that somebody waits for its files, so the upload gets a run that says why.
    const told = () => here.messages.findLast(({ type }) => type === "events")?.["subscribed"];
    await vi.waitFor(() => expect(told()).toEqual(["site.uploaded"]));
    expect(there.messages.findLast(({ type }) => type === "events")?.["subscribed"]).toEqual([]);
    const data = { uploadId: "u", filename: "scan.pdf", contentType: "application/pdf", sizeBytes: 4 };
    const event = { type: "site.uploaded", subject: "ms-far", id: "far-1", data };
    expect((await board.box.op("events.publish", event)).data).toMatchObject({ deliveries: 1 });
    const runs = async () =>
      (await op("deliveries.list", { subscriptionId })).data!["deliveries"] as { id: string }[];
    const dead = [{ state: "dead", error: expect.stringContaining(why) }];
    expect(await runs()).toMatchObject(dead);
    const claim = async (box: typeof board.box) =>
      (await box.op("deliveries.claim", { pinnedRecipes: true })).data?.["delivery"];
    await op("deliveries.replay", { deliveryId: (await runs())[0]!.id });
    for (const box of [other.box, board.box]) expect(await claim(box)).toBeNull();
    expect((await runs()).every(({ error }: any) => error.includes(why))).toBe(true);

    // Nothing else in the Room has files, so another such handler is refused, also on the machine of the Site.
    for (const box of [other.box, board.box])
      expect((await op("subscriptions.create", spec(box.id))).error?.message).toContain(why);
    const recipe = { source: "ana/shop:kitshn.recipe.ts", name: "sort" };
    const replace = {
      source: recipe.source,
      expected: [],
      keep: [],
      specs: [spec(other.box.id, { recipe })],
    };
    const replaced = await op("subscriptions.replace", replace);
    expect(replaced, JSON.stringify(replaced)).toMatchObject({
      ok: true,
      data: { changed: 1, warning: expect.stringContaining(why) },
    });
    // With a Site at Cloudflare in the Room it has work.
    const cloud = await made(
      "card.create",
      {
        name: "cloud",
        roomId,
        placeId: null,
        capabilities: { workload: { driver: "site", hostname: "ms-cloud.example.com" } },
      },
      "cardId",
    );
    await made("site.configure", { cardId: cloud, active: { uploads: { enabled: true } } }, "changeId");
    const mixed = await op("subscriptions.create", spec(other.box.id));
    expect(mixed, JSON.stringify(mixed)).toMatchObject({
      ok: true,
      data: { warning: expect.stringContaining(why) },
    });
    expect(JSON.stringify(mixed)).not.toContain(cloud);

    // Without uploads, and for a handler that names the Site, there is nothing to say.
    const own = { ...spec(board.box.id), where: { subject: "ms-far" } };
    expect((await op("subscriptions.create", own)).data).not.toHaveProperty("warning");
    expect(await op("site.configure", { cardId: "ms-far", active: { state: true } })).toMatchObject({
      ok: true,
    });
    expect(await files()).toEqual([]);
  });

  it("tells the machine at once of Sign out everywhere, and which logins a private Site has", async () => {
    const board = await site("ms-out", { state: true });
    // As the reconciler leaves the application of its address.
    await inKernel((sql) =>
      putCfObject(sql, {
        kind: "access_app",
        key: appKey("ms-out" as CardId, board.host),
        error: null,
        retryAt: null,
        desired: { domain: board.host },
        applied: { id: "a", aud: "aud-ms-out", revoke: false, body: { domain: board.host } },
      }),
    );
    const daemon = await board.box.daemon(V3_PROTOCOL);
    const policy = async (ready: (policy: Record<string, any>) => boolean) => {
      const last = () => daemon.messages.findLast(({ type }) => type === "grants") as Record<string, any>;
      await vi.waitFor(() => expect(ready(last())).toBe(true));
      return last();
    };
    const before = await policy((each) => each["policy"].cards.length > 0);
    expect(before["policy"].cards[0].audiences).toEqual([{ aud: "aud-ms-out", passkey: false }]);
    const now = Math.floor(Date.now() / 1000);
    expect((await dev("/api/sessions/sign-out-all", { method: "POST" })).status).toBe(200);
    const after = await policy((each) => each["policy"].cards[0]?.audiences[0].signedOutAt >= now);
    expect(after["policy"].revision).toBeGreaterThan(before["policy"].revision);

    // Ana reads with any login and writes with a passkey, so the private Site has a login for that.
    const logins = (each: Record<string, any>) =>
      each["tables"].find((table: any) => table.cardId === "ms-out")?.activeSite.logins;
    expect(logins(after)).toEqual({ plain: true, passkey: false });
    await inKernel((sql) => {
      sql.exec("DELETE FROM wires WHERE target_id = 'ms-out'");
      putWire(
        sql,
        storeWire("ms-out-view", { who: board.ana, targetKind: "card", targetId: "ms-out", level: "view" }),
      );
      putWire(
        sql,
        storeWire("ms-out-use", {
          who: board.ana,
          targetKind: "card",
          targetId: "ms-out",
          level: "use",
          needsPasskey: true,
        }),
      );
    });
    await made("room.create", { name: "ms-out", parentRoomId: null }, "roomId");
    expect(logins(await policy((each) => logins(each)?.passkey === true))).toEqual({
      plain: false,
      passkey: true,
    });
  });

  it("tells the pages on the machine each step of a queued call, also when its hook is gone", async () => {
    await app("ms-steps-app");
    upstream(() => new Response("ok"));
    const hooks = { later: calls("ms-steps-app", { delivery: "queue" }), other: calls("ms-steps-app") };
    const board = await site("ms-steps", { hooks });
    const daemon = await board.box.daemon(V3_PROTOCOL);
    const ops = [{ name: "site.data", mode: "call", level: "control" }];
    const plugin = {
      plugin: "site",
      version: "3.0.0",
      external: false,
      capability: { workload: ["site"] },
      ops,
    };
    daemon.socket.send(JSON.stringify({ type: "status", version: "3.0.0", os: "linux", plugins: [plugin] }));
    const steps = () =>
      daemon.messages
        .filter(({ type, op }) => type === "op" && op === "site.data")
        .map(({ input }) => (input as { args: [{ delivery: { status: string } }, string] }).args)
        .map(([{ delivery }, principal]) => [delivery.status, principal]);
    const queue = async () =>
      (await board.call("hook/later", await board.token(board.laptop))).body!["deliveryId"] as string;
    await vi.waitFor(async () => {
      const { machines } = (await (await dev("/api/plugins")).json()) as { machines: Record<string, any>[] };
      const here = machines.find(({ placeId }) => placeId === board.box.id);
      expect(JSON.stringify(here?.["plugins"])).toContain("site");
    });
    const deliveryId = await queue();
    await runAlarm(object("ms-steps"));
    await vi.waitFor(() =>
      expect(steps()).toEqual([
        ["queued", board.ana],
        ["delivered", board.ana],
      ]),
    );
    await inKernel((sql) => {
      const workload = { driver: "site", hostname: board.host };
      putCard(
        sql,
        card("ms-steps", {
          placeId: board.box.id,
          capabilities: { workload, data: { hooks: { other: hooks.other } } },
        }),
      );
    });
    expect((await op("site.replay", { cardId: "ms-steps", deliveryId })).ok).toBe(true);
    await runAlarm(object("ms-steps"));
    const all = ["queued", "delivered", "queued", "failed"].map((status) => [status, board.ana]);
    await vi.waitFor(() => expect(steps()).toEqual(all));
  });

  it("keeps a live Site on its machine, and says what works instead", async () => {
    const board = await site("ms-stay", { state: true });
    const other = await machine("ms-stay-other");
    const release = async (cardId: string, runsOn?: string[]) => {
      const file = { path: "index.html", contentType: "text/html", sha256: "a".repeat(64) };
      const manifest = { key: "app", move: false, files: [file], ...(runsOn && { runsOn }) };
      const answer = await op("release.deploy", { cardId, requestId: crypto.randomUUID(), manifest });
      return answer.error?.message ?? "planned";
    };
    const refused = await release("ms-stay", [other.id]);
    expect(refused).toContain("runs on the machine ms-stay-box, and only a Site at Cloudflare can move");
    expect(refused).toContain("remove runsOn from its recipe");
    for (const runsOn of [undefined, [board.box.id], [other.id, board.box.id]])
      expect(await release("ms-stay", runsOn), String(runsOn)).not.toContain("cannot move");
    // At Cloudflare and with nothing published, the map moves it, and the same deploy goes on.
    const create = {
      name: "New",
      roomId: "private",
      placeId: null,
      capabilities: { workload: { driver: "site" } },
    };
    const fresh = await made("card.create", create, "cardId");
    expect(await release(fresh, [board.box.id])).toContain("choose its machine on the map");
    expect(await op("card.set_place", { cardId: fresh, placeId: board.box.id })).toMatchObject({ ok: true });
    expect(await release(fresh, [board.box.id])).not.toContain("cannot move");
  });
});
