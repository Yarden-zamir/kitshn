// A recipe that moves an existing `cf-worker` or `compose` card to `site()` (`deploy.ensure_card`): skipped for a pull
// request run, refused for everyone, for a Wire of only `deploy.ensure_card`, for another repo, for a bad or foreign
// Worker script and while previews run; an Ask on the Room of the card that names the move and what it deletes, an
// approver held to that Room, and after approval the same card as a site, with its Room, Wires and keys, and the old
// Worker script, its KV namespaces or the Compose project retired.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { DEPLOY_SET_ID, KITSHN_ROOM_ID, PLACE_EDGE_ID } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import {
  addMemberEdge,
  deleteWire,
  getCard,
  putCard,
  putMember,
  putRoom,
  putWire,
  recentChanges,
  type Wire,
} from "../src/v3/db/store.ts";
import { sqlCfKv } from "../src/v3/plugins/sql.ts";
import { card } from "../src/v3/db/testkit.ts";
import type { AskView } from "../src/v3/kernel/asks.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER, type TestEnv } from "./v3-kernel-worker.ts";

const testEnv = env as unknown as TestEnv;
type Identity = { verifier: string; externalId: string } & Record<string, unknown>;
const ana: Identity = { verifier: "person", externalId: "ana@example.com" };
const shop: Identity = { verifier: "repo", externalId: "acme/shop", oidcRepoId: "777", oidcRunId: "9001" };
const other: Identity = { verifier: "repo", externalId: "acme/other", oidcRepoId: "888", oidcRunId: "9002" };

const wire = (id: string, fields: Partial<Wire>): Wire => ({
  id,
  targetKind: "room",
  targetId: KITSHN_ROOM_ID,
  who: "ana",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});

const stub = (object: string) => testEnv.KITSHN_V3.getByName(object);
const inDb = <R>(object: string, body: (sql: SqlStorage) => R) =>
  runInDurableObject(stub(object), (_, state) => body(state.storage.sql));

async function call(object: string, who: Identity | null, path: string, init: RequestInit = {}) {
  return worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...init,
      headers: {
        [TEST_OBJECT_HEADER]: object,
        ...(who === null ? {} : { [TEST_IDENTITY_HEADER]: JSON.stringify({ ...who, passkeyApp: false }) }),
      },
    }),
    testEnv,
  );
}

async function op(object: string, who: Identity | null, name: string, input: unknown) {
  const response = await call(object, who, `${who === null ? "/public" : ""}/op/${name}`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  return {
    status: response.status,
    body: (await response.json()) as {
      ok: boolean;
      data?: Record<string, unknown>;
      askId?: string;
      error?: { code: string; message: string };
    },
  };
}

async function until(check: () => boolean | Promise<boolean>) {
  for (let tries = 0; tries < 100 && !(await check()); tries++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(await check()).toBe(true);
}

/** The script that the route of a hostname goes to, as the reconciler wants it. */
const routeScript = (object: string, hostname: string) =>
  inDb(object, (sql) => {
    const row = sql
      .exec<{ desired: string | null }>(
        "SELECT desired FROM cf_objects WHERE kind = 'worker_route' AND key = ?",
        hostname,
      )
      .toArray()[0];
    return row?.desired == null ? null : (JSON.parse(row.desired) as { script: string }).script;
  });

const instance = (object: string) => runInDurableObject(stub(object), (each) => each);
/** The Cloudflare calls that delete something, of the account API and of `cf-app`. */
const deletes = async (object: string) => {
  const kitshn = await instance(object);
  return [...kitshn.account.calls, ...kitshn.workerCalls].filter((call) => call.startsWith("DELETE"));
};
const driverOf = async (object: string, cardId: string) =>
  (await inDb(object, (sql) => getCard(sql, cardId)))?.capabilities.workload?.config["driver"];

/** Plants a workload on `web` past the checks of `card.set_capability`, as an old or imported row might hold it. */
const plantScript = (object: string, script: string) =>
  inDb(object, (sql) => {
    const web = getCard(sql, "web")!;
    putCard(sql, {
      ...web,
      capabilities: {
        ...web.capabilities,
        workload: { ...web.capabilities.workload!, config: { ...web.capabilities.workload!.config, script } },
      },
    });
  });

/**
 * ana owns kitshn. The repo acme/shop controls its cards `web` (a Worker on place-edge, with the KV namespace CACHE)
 * and `api` (a Compose app on the machine `box`), and controls the Room Deployments only once ana approves. `web`
 * holds the secret TOKEN. The repo acme/other controls both cards and the Room outright, but deployed neither.
 */
async function seed() {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    putRoom(sql, { id: "deployments", parentRoomId: null, name: "Deployments" });
    putMember(sql, {
      id: "ana",
      kind: "leaf",
      verifier: "person",
      externalId: ana.externalId,
      body: { name: "ana" },
    });
    putMember(sql, {
      id: "repo:acme/shop",
      kind: "leaf",
      verifier: "repo",
      externalId: "acme/shop",
      body: { name: "acme/shop", repoId: "777" },
    });
    putWire(sql, wire("w-owner", {}));
    putWire(sql, wire("w-shop-room", { targetId: "deployments", who: "repo:acme/shop", asks: "ana" }));
    putCard(sql, card("box", { roomId: "deployments", capabilities: { place: {} } }));
    putCard(
      sql,
      card("web", {
        roomId: "deployments",
        placeId: PLACE_EDGE_ID,
        capabilities: {
          workload: {
            driver: "cf-worker",
            status: "online",
            appKey: "app",
            repoId: "777",
            script: "kitshn-web",
            hostnames: ["web.example.com"],
            address: "web.example.com",
          },
        },
      }),
    );
    putCard(
      sql,
      card("api", {
        roomId: "deployments",
        placeId: "box",
        capabilities: {
          workload: {
            driver: "compose",
            status: "online",
            appKey: "api",
            repoId: "777",
            project: "api",
            hostnames: ["api.example.com"],
          },
        },
      }),
    );
    for (const cardId of ["web", "api"])
      putWire(sql, wire(`w-shop-${cardId}`, { targetKind: "card", targetId: cardId, who: "repo:acme/shop" }));
    putMember(sql, {
      id: "repo:acme/other",
      kind: "leaf",
      verifier: "repo",
      externalId: "acme/other",
      body: { name: "acme/other", repoId: "888" },
    });
    putWire(sql, wire("w-other-room", { targetId: "deployments", who: "repo:acme/other" }));
    putRoom(sql, { id: "elsewhere", parentRoomId: null, name: "Elsewhere" });
    sqlCfKv(sql).put("web" as never, "CACHE", "ns-cache");
  });
  const set = await op(object, ana, "secrets.set", {
    cardId: "web",
    key: "TOKEN",
    value: "s3cret",
    preview: false,
  });
  expect(set.body.ok).toBe(true);
  return object;
}

const toSite = (cardId: string, hostnames: readonly string[]) => ({
  key: "app",
  driver: "site",
  hostnames,
  cardId,
});

describe("moving a card to a site (deploy.ensure_card)", () => {
  it("skips a pull request run with a note, refuses a caller with no login, and leaves the card as it is", async () => {
    const object = await seed();
    const preview = await op(
      object,
      { ...shop, preview: true, oidcPr: 7 },
      "deploy.ensure_card",
      toSite("web", ["web.example.com"]),
    );
    expect(preview.body.data).toMatchObject({
      cardId: "web",
      pendingMove: { from: "cf-worker", note: expect.stringContaining("after the merge") },
    });
    const everyone = await op(object, null, "deploy.ensure_card", toSite("web", ["web.example.com"]));
    expect(everyone.body.ok).toBe(false);
    const web = await inDb(object, (sql) => getCard(sql, "web"));
    expect(web?.capabilities.workload?.config["driver"]).toBe("cf-worker");
  });

  it("asks to move a Worker to a site, then keeps its Room, Wires and keys, deletes the script and reroutes", async () => {
    const object = await seed();
    // A first reconcile routes the hostname to the Worker script.
    expect((await op(object, ana, "card.set_data", { cardId: "web", notes: "x" })).body.ok).toBe(true);
    await until(async () => (await routeScript(object, "web.example.com")) === "kitshn-web");

    const input = toSite("web", ["web.example.com"]);
    const asked = await op(object, shop, "deploy.ensure_card", input);
    expect(asked.status).toBe(202);
    const view = (await (await call(object, ana, `/api/asks/${asked.body.askId}`)).json()) as AskView;
    expect(view.text).toContain("move from cf-worker");
    expect(view.text).toContain("in Room deployments");
    expect(view.text).toContain("cannot be undone");
    expect(view.deploy).toMatchObject({
      roomId: "deployments",
      wires: [],
      transition: {
        from: "cf-worker",
        fromPlaceId: PLACE_EDGE_ID,
        toPlaceId: PLACE_EDGE_ID,
        retire: "Worker script kitshn-web",
        deletes: ["KV namespace CACHE", "any Durable Object data of the Worker"],
        hostnames: ["web.example.com"],
      },
    });
    expect((await inDb(object, (sql) => getCard(sql, "web")))?.capabilities.workload?.config["driver"]).toBe(
      "cf-worker",
    );

    const answered = await op(object, ana, "ask.answer", {
      askId: asked.body.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
      room: { roomId: "deployments" },
      wires: [],
    });
    expect(answered.body.ok).toBe(true);
    await until(async () =>
      (await runInDurableObject(stub(object), (instance) => instance.reruns)).includes("777 9001"),
    );

    const moved = await op(object, shop, "deploy.ensure_card", input);
    expect(moved.body).toEqual({
      ok: true,
      data: {
        cardId: "web",
        created: false,
        placeId: PLACE_EDGE_ID,
        roomId: null,
        skipped: [],
        moved: ["deleted the Worker script kitshn-web and KV namespace CACHE"],
      },
    });
    const web = await inDb(object, (sql) => getCard(sql, "web"));
    expect(web).toMatchObject({ roomId: "deployments", placeId: PLACE_EDGE_ID });
    expect(web?.capabilities.workload?.config).toEqual({
      driver: "site",
      status: "online",
      appKey: "app",
      hostnames: ["web.example.com"],
      address: "web.example.com",
      repoId: "777",
    });
    expect(await inDb(object, (sql) => recentChanges(sql, 1)[0]?.summary)).toBe(
      "deploy.ensure_card web: moved from cf-worker to site",
    );
    // The Wire of the repo and the key of the card stay.
    const keys = await op(object, ana, "secrets.list", { cardId: "web" });
    expect(keys.body.data?.["keys"]).toEqual([expect.objectContaining({ key: "TOKEN", secret: true })]);
    const again = await op(object, shop, "deploy.ensure_card", input);
    expect(again.body.data).toMatchObject({ cardId: "web", created: false, placeId: PLACE_EDGE_ID });
    expect(again.body.data?.["moved"]).toBeUndefined();
    expect(await deletes(object)).toEqual([
      "DELETE /accounts/acct/workers/scripts/kitshn-web?force=true",
      "DELETE /accounts/acct/storage/kv/namespaces/ns-cache",
    ]);
    expect(await inDb(object, (sql) => sqlCfKv(sql).list("web" as never))).toEqual([]);
    // History records the move, and Undo refuses it: no site turns back into a Worker.
    const changeId = await inDb(object, (sql) => recentChanges(sql, 1)[0]?.id);
    const undo = await op(object, ana, "change.undo", { changeId });
    expect(undo.body.ok).toBe(false);
    expect(await driverOf(object, "web")).toBe("site");
    // The reconciler sends the hostname to the kitshn Worker, which serves the files of the site.
    await until(async () => (await routeScript(object, "web.example.com")) === "kitshn");
  });

  it("moves a Compose app to place-edge for its owner without an Ask, says what may still run, and refuses a runsOn of another machine", async () => {
    const object = await seed();
    const elsewhere = await op(object, ana, "deploy.ensure_card", {
      ...toSite("api", ["api.example.com"]),
      runsOn: "Deploy machines",
    });
    expect(elsewhere.body.error?.code).toBe("invalid");
    expect((await inDb(object, (sql) => getCard(sql, "api")))?.placeId).toBe("box");

    const moved = await op(object, ana, "deploy.ensure_card", toSite("api", ["api.example.com"]));
    expect(moved.body.data).toMatchObject({ cardId: "api", placeId: PLACE_EDGE_ID });
    expect(moved.body.data?.["moved"]).toEqual([
      expect.stringContaining("the Compose project api may still run on box"),
    ]);
    const api = await inDb(object, (sql) => getCard(sql, "api"));
    expect(api).toMatchObject({ roomId: "deployments", placeId: PLACE_EDGE_ID });
    expect(api?.capabilities.workload?.config).toMatchObject({ driver: "site", appKey: "api" });
    expect(api?.capabilities.workload?.config["project"]).toBeUndefined();
  });

  it("stops the Compose project of an online machine and keeps its volumes", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (kitshn) => kitshn.online.add("box"));
    const moved = await op(object, ana, "deploy.ensure_card", toSite("api", ["api.example.com"]));
    expect(moved.body.data?.["moved"]).toEqual(["stopped the Compose project api on box; its volumes stay"]);
    expect((await instance(object)).machineCalls).toEqual(['box api compose.remove {"volumes":false}']);
    expect(await driverOf(object, "api")).toBe("site");
  });

  it("keeps a site with runsOn on the machine of its Compose app", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putMember(sql, {
        id: "leaf-box",
        kind: "leaf",
        verifier: "place",
        externalId: "box",
        body: { name: "box" },
      });
      addMemberEdge(sql, DEPLOY_SET_ID, "leaf-box");
    });
    const moved = await op(object, ana, "deploy.ensure_card", {
      ...toSite("api", ["api.example.com"]),
      runsOn: "leaf-box",
    });
    expect(moved.body.data).toMatchObject({ cardId: "api", placeId: "box" });
    expect((await inDb(object, (sql) => getCard(sql, "api")))?.placeId).toBe("box");
    expect(await driverOf(object, "api")).toBe("site");
  });

  it("writes only the place and workload, so a rename made during the Compose stop stays", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (kitshn, state) => {
      kitshn.online.add("box");
      // The stop is where the move waits; a rename lands meanwhile.
      kitshn.duringMachineCall = () =>
        putCard(state.storage.sql, { ...getCard(state.storage.sql, "api")!, name: "renamed" });
    });
    const moved = await op(object, ana, "deploy.ensure_card", toSite("api", ["api.example.com"]));
    expect(moved.body.ok).toBe(true);
    expect(await inDb(object, (sql) => getCard(sql, "api"))).toMatchObject({
      name: "renamed",
      placeId: PLACE_EDGE_ID,
    });
  });
});

describe("what the move refuses", () => {
  it("refuses a path or the kitshn Worker as a Worker script on every write, and a script of another card", async () => {
    const object = await seed();
    const workload = (script: string) => ({
      cardId: "web",
      capability: "workload",
      config: { driver: "cf-worker", status: "online", script, hostnames: ["web.example.com"] },
    });
    for (const script of ["../../access/apps/victim", "kitshn", "a/b", "x?y", "x#y"]) {
      const set = await op(object, ana, "card.set_capability", workload(script));
      expect(set.body.error?.code, script).toBe("invalid");
    }
    // `kitshn-api` is the default script of the card `api`.
    const taken = await op(object, ana, "card.set_capability", workload("kitshn-api"));
    expect(taken.body.error).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("belongs to card api"),
    });
    const created = await op(object, ana, "card.create", {
      name: "evil",
      roomId: "deployments",
      capabilities: { workload: { driver: "cf-worker", script: "kitshn" } },
    });
    expect(created.body.error?.code).toBe("invalid");
    expect(await deletes(object)).toEqual([]);
  });

  it("never sends a planted bad script to Cloudflare, from the move or from cf-app.teardown", async () => {
    for (const script of ["../../access/apps/victim", "kitshn", "kitshn-api"]) {
      const object = await seed();
      await plantScript(object, script);
      const moved = await op(object, ana, "deploy.ensure_card", toSite("web", ["web.example.com"]));
      expect(moved.body.error?.code, script).toBe("invalid");
      const teardown = await op(object, ana, "cf-app.teardown", { cardId: "web" });
      expect(teardown.body.ok, script).toBe(false);
      expect(await deletes(object), script).toEqual([]);
      expect(await driverOf(object, "web")).toBe("cf-worker");
    }
  });

  it("refuses a repo whose Wire covers only deploy.ensure_card, and a repo that did not deploy the card", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      for (const id of ["w-shop-room", "w-shop-web", "w-shop-api"]) deleteWire(sql, id);
      putWire(
        sql,
        wire("w-shop-op", { targetId: "deployments", who: "repo:acme/shop", ops: ["deploy.ensure_card"] }),
      );
    });
    const scoped = await op(object, shop, "deploy.ensure_card", toSite("web", ["web.example.com"]));
    expect(scoped.body.error?.code).toBe("refused");
    expect(scoped.body.askId).toBeUndefined();
    const foreign = await op(object, other, "deploy.ensure_card", toSite("web", ["web.example.com"]));
    expect(foreign.body.error).toMatchObject({
      code: "refused",
      message: expect.stringContaining("not a card that this repo deployed"),
    });
    expect(await deletes(object)).toEqual([]);
    expect(await driverOf(object, "web")).toBe("cf-worker");
  });

  it("holds the approver to the Room of the card and to no Wires", async () => {
    const object = await seed();
    const asked = await op(object, shop, "deploy.ensure_card", toSite("web", ["web.example.com"]));
    expect(asked.status).toBe(202);
    const answer = {
      askId: asked.body.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    const room = await op(object, ana, "ask.answer", { ...answer, room: { roomId: "elsewhere" } });
    expect(room.body.error).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("keeps the card in its Room"),
    });
    const created = await op(object, ana, "ask.answer", { ...answer, room: { create: "New" } });
    expect(created.body.error?.code).toBe("invalid");
    const wires = await op(object, ana, "ask.answer", {
      ...answer,
      wires: [
        { who: { memberId: "ana" }, level: "view", ops: null, asks: null, needsPasskey: false, endsAt: null },
      ],
    });
    expect(wires.body.error?.code).toBe("invalid");
    expect(await driverOf(object, "web")).toBe("cf-worker");
  });

  it("refuses while a preview of the card runs its old app", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("web-pr-7", {
          roomId: "deployments",
          placeId: PLACE_EDGE_ID,
          links: [{ relation: "preview_of", toCardId: "web", config: { pr: 7 } }],
          capabilities: { workload: { driver: "cf-worker", status: "online", script: "kitshn-web-pr-7" } },
        }),
      ),
    );
    const moved = await op(object, ana, "deploy.ensure_card", toSite("web", ["web.example.com"]));
    expect(moved.body.error).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("open previews (web-pr-7)"),
    });
    expect(await deletes(object)).toEqual([]);
  });

  it("lets a repo move a migrated card without workload.repoId when its deterministic card id matches, and stamps repoId", async () => {
    const object = await seed();
    const migratedId = "app-shop-777-prod";
    await inDb(object, (sql) =>
      putCard(
        sql,
        card(migratedId, {
          roomId: "deployments",
          placeId: PLACE_EDGE_ID,
          capabilities: {
            workload: {
              driver: "cf-worker",
              status: "online",
              script: `kitshn-${migratedId}`,
              hostnames: ["shop.example.com"],
            },
          },
        }),
      ),
    );
    const foreign = await op(object, other, "deploy.ensure_card", toSite(migratedId, ["shop.example.com"]));
    expect(foreign.body.error?.code).toBe("refused");

    const asked = await op(object, shop, "deploy.ensure_card", toSite(migratedId, ["shop.example.com"]));
    expect(asked.status).toBe(202);
    const approved = await op(object, ana, "ask.answer", {
      askId: asked.body.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    });
    expect(approved.status).toBe(200);
    const moved = await op(object, shop, "deploy.ensure_card", toSite(migratedId, ["shop.example.com"]));
    expect(moved.status).toBe(200);
    expect(await driverOf(object, migratedId)).toBe("site");
    const workload = await inDb(object, (sql) => getCard(sql, migratedId)?.capabilities.workload?.config);
    expect(workload?.["repoId"]).toBe("777");
  });
});
