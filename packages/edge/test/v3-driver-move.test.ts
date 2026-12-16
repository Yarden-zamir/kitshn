// A recipe that moves an existing `cf-worker` or `compose` card to `site()` (`release.deploy`): skipped for a pull
// request run, refused for everyone, for a Wire of only `deploy.ensure_card`, for another repo, for a bad or foreign
// Worker script and while previews run; an Ask on the Room of the card that names the move and what it deletes, an
// approver held to that Room, and after approval the same card as a site, with its Room, Wires and keys, and the old
// Worker script, its KV namespaces or the Compose project retired.
import { DAEMON_EXPOSURES_KIND } from "../src/v3/kernel/hosts.ts";
import { resolveContent } from "../src/v3/kernel/content.ts";
import { activeSiteRevision } from "../src/v3/kernel/release-store.ts";
import { claimSitePurge, SITE_RETENTION_MS } from "../src/v3/kernel/site-retention.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { DEPLOY_SET_ID, DEPLOY_SET_NAME, KITSHN_ROOM_ID, PLACE_EDGE_ID } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import {
  addMemberEdge,
  deleteWire,
  getCard,
  putCard,
  putMember,
  putPluginKv,
  putRoom,
  putWire,
  recentChanges,
  removeMemberEdge,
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
        ...init.headers,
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
async function seed(offlineZones = false) {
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
        name: "Storefront",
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
            deploy: { activeRelease: "v1", slot: null },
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
  if (offlineZones)
    await runInDurableObject(stub(object), (instance) => {
      instance.offlineZones = true;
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

const discover = (cardId: string, hostnames: readonly string[]) => ({
  key: "app",
  driver: "site",
  hostnames,
  cardId,
});

const toSite = (cardId: string, hostnames: string[]) => ({
  cardId,
  requestId: "example",
  manifest: {
    key: "app",
    move: true,
    hostnames,
    files: [
      {
        path: "index.html",
        contentType: "text/html",
        sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      },
    ],
  },
});
async function upload(
  object: string,
  who: Identity,
  cardId: string,
  revision: unknown,
  body = "hello",
  path = "index.html",
) {
  return call(object, who, "/op/release.upload", {
    method: "POST",
    headers: {
      "x-kitshn-input": JSON.stringify({ cardId, revision, path }),
      "content-type": "application/octet-stream",
    },
    body,
  });
}
async function publish(object: string, who: Identity, input: ReturnType<typeof toSite>) {
  const result = await op(object, who, "release.deploy", input);
  expect(result.body).toMatchObject({ ok: true, data: { state: "staging" } });
  const ref = { cardId: input.cardId, revision: result.body.data!["revision"] };
  expect((await upload(object, who, ref.cardId, ref.revision)).status).toBe(200);
  const activated = await op(object, who, "release.activate", { ...ref, manifest: input.manifest });
  expect(activated.body).toMatchObject({ ok: true, data: { state: "routing" } });
  return ref;
}
async function routed(object: string, id: string) {
  await until(() =>
    inDb(
      object,
      (sql) =>
        sql
          .exec("SELECT 1 FROM site_releases WHERE card_id=? AND current=1 AND routed_at IS NOT NULL", id)
          .toArray().length === 1,
    ),
  );
}

describe("moving a card to a site (release.deploy)", () => {
  it("retains only the existing Site apex when releasing without reconciliation", async () => {
    const object = await seed(true);
    await inDb(object, (sql) => {
      putCard(
        sql,
        card("legacy", {
          roomId: "deployments",
          placeId: PLACE_EDGE_ID,
          capabilities: { workload: { driver: "site", hostnames: ["example.com"] } },
        }),
      );
    });
    for (const hostname of ["kit.example.com", "kitshn-s-box.example.com", "outside.test"]) {
      const refused = await op(object, ana, "release.deploy", toSite("legacy", [hostname]));
      expect(refused.body.error?.code, hostname + JSON.stringify(refused.body)).toBe("refused");
    }
    const ref = await publish(object, ana, toSite("legacy", ["example.com"]));
    expect(await inDb(object, (sql) => activeSiteRevision(sql, "legacy"))).toBe(ref.revision);
    const other = await seed(true);
    expect((await op(other, ana, "release.deploy", toSite("web", ["example.com"]))).body.error?.code).toBe(
      "refused",
    );
  });
  it("skips a pull request run with a note, refuses a caller with no login, and leaves the card as it is", async () => {
    const object = await seed();
    const preview = await op(
      object,
      { ...shop, preview: true, oidcPr: 7 },
      "deploy.ensure_card",
      discover("web", ["web.example.com"]),
    );
    expect(preview.body.data).toMatchObject({
      cardId: "web",
      pendingMove: { from: "cf-worker", note: expect.stringContaining("after the merge") },
    });
    const everyone = await op(object, null, "deploy.ensure_card", discover("web", ["web.example.com"]));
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
    const asked = await op(object, shop, "release.deploy", input);
    expect(asked.status).toBe(202);
    const view = (await (await call(object, ana, `/api/asks/${asked.body.askId}`)).json()) as AskView;
    expect(view.text).toContain("move from cf-worker");
    expect(view.text).toContain("in Room deployments");
    expect(view.text).toContain("cannot be undone");
    expect(view.cardId).toBeNull();
    expect(view.pending.map(({ requirement }) => requirement.targetId)).toEqual(["deployments"]);
    expect(view.deploy).toMatchObject({
      roomId: "deployments",
      wires: [],
      transition: {
        cardId: "web",
        cardName: "Storefront",
        additionalEffects: [],
        from: "cf-worker",
        fromPlaceId: PLACE_EDGE_ID,
        toPlaceId: PLACE_EDGE_ID,
        retire: "Worker script kitshn-web (deployment-one)",
        deletes: ["KV namespace CACHE (ns-cache)", "any Durable Object data of the Worker"],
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
      targetScope: "room",
      opScope: "op",
      room: { roomId: "deployments" },
      wires: [],
    });
    expect(answered.body.ok).toBe(true);
    await until(async () =>
      (await runInDurableObject(stub(object), (instance) => instance.reruns)).includes("777 9001"),
    );

    for (const manifest of [
      { ...input.manifest, active: { kv: true } },
      { ...input.manifest, files: [{ ...input.manifest.files[0], sha256: "a".repeat(64) }] },
    ]) {
      const changed = await op(object, shop, "release.deploy", { ...input, manifest });
      expect(changed.status).toBe(202);
      expect(changed.body.askId).not.toBe(asked.body.askId);
    }
    const ref = await publish(object, shop, input);
    expect(await deletes(object)).toEqual([]);
    await routed(object, "web");
    expect((await op(object, shop, "release.activate", ref)).body.data?.["state"]).toBe("confirmed");
    expect((await op(object, shop, "release.activate", ref)).body.data?.["state"]).toBe("confirmed");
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
      "release.deploy web: moved from cf-worker to site",
    );
    // The Wire of the repo and the key of the card stay.
    const keys = await op(object, ana, "secrets.list", { cardId: "web" });
    expect(keys.body.data?.["keys"]).toEqual([expect.objectContaining({ key: "TOKEN", secret: true })]);
    const again = await op(object, shop, "release.deploy", input);
    expect(again.body.data).toMatchObject({
      revision: ref.revision,
      state: "confirmed",
      placeId: PLACE_EDGE_ID,
    });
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

  it("names the moved card and all Active Site access even when only the API and Room need approval", async () => {
    const object = await seed();
    await inDb(object, (sql) => deleteWire(sql, "w-shop-api"));
    const input = toSite("web", ["web.example.com"]);
    const active = {
      hooks: {
        submit: {
          target: { kind: "card", cardId: "api", path: "/submit" },
          turnstile: { secretStore: { storeId: "web", key: "TOKEN" } },
        },
      },
    };
    const asked = await op(object, shop, "release.deploy", {
      ...input,
      manifest: { ...input.manifest, active },
    });
    expect(asked.status).toBe(202);
    const view = (await (await call(object, ana, `/api/asks/${asked.body.askId}`)).json()) as AskView;
    expect(view.cardId).toBe("api");
    expect(view.deploy?.transition).toMatchObject({
      cardId: "web",
      cardName: "Storefront",
      additionalEffects: ["Replace Active Site config", "Use api", "Read secret TOKEN from Storefront (web)"],
    });
    expect(view.effects).toContain("control on Storefront · secrets.read.TOKEN");
    const caller = (await (await call(object, shop, `/api/asks/${asked.body.askId}`)).json()) as AskView;
    expect(caller.deploy?.transition).toMatchObject({ cardName: "web", additionalEffects: [] });
  });

  it("identifies a Compose move in the Inbox even when only the Room needs approval", async () => {
    const object = await seed();
    const asked = await op(object, shop, "release.deploy", toSite("api", ["api.example.com"]));
    expect(asked.status).toBe(202);
    const { asks } = (await (await call(object, ana, "/api/asks/pending")).json()) as { asks: AskView[] };
    expect(asks[0]?.deploy?.transition).toMatchObject({
      cardId: "api",
      cardName: "api",
      from: "compose",
      deletes: [],
      additionalEffects: [],
    });
  });

  it("stops stale cleanup after a namespace replacement, without forgetting new bindings", async () => {
    const object = await seed();
    const input = toSite("web", ["web.example.com"]);
    const ref = await publish(object, ana, input);
    await routed(object, "web");
    await inDb(object, (sql) => {
      sqlCfKv(sql).put("web" as never, "CACHE", "new-id");
      sqlCfKv(sql).put("web" as never, "LATER", "later-id");
    });
    expect((await op(object, ana, "release.activate", ref)).body.data?.["state"]).toBe("cleanup");
    expect(await deletes(object)).toEqual([]);
    expect(await inDb(object, (sql) => sqlCfKv(sql).list("web" as never))).toEqual([
      { name: "CACHE", namespaceId: "new-id" },
      { name: "LATER", namespaceId: "later-id" },
    ]);
  });

  it("refuses authority revoked after the upload", async () => {
    const object = await seed();
    const input = toSite("web", ["web.example.com"]);
    const started = await op(object, ana, "release.deploy", input);
    const revision = started.body.data!["revision"];
    expect((await upload(object, ana, "web", revision)).ok).toBe(true);
    await inDb(object, (sql) => deleteWire(sql, "w-owner"));
    expect(
      (await op(object, ana, "release.activate", { cardId: "web", revision, manifest: input.manifest })).body
        .ok,
    ).toBe(false);
    expect(await driverOf(object, "web")).toBe("cf-worker");
    expect(await deletes(object)).toEqual([]);
  });
  it("keeps Compose through upload failure, activation and lost replies, then resumes exact cleanup", async () => {
    const object = await seed();
    const input = toSite("api", ["api.example.com"]);
    const first = await op(object, ana, "release.deploy", input);
    expect(first.body).toMatchObject({ ok: true, data: { state: "staging" } });
    const ref = { cardId: "api", revision: first.body.data!["revision"] };
    expect((await op(object, ana, "release.deploy", input)).body).toEqual(first.body);
    expect((await upload(object, ana, "api", ref.revision, "wrong")).ok).toBe(false);
    expect((await op(object, ana, "release.activate", { ...ref, manifest: input.manifest })).body.ok).toBe(
      false,
    );
    expect(await driverOf(object, "api")).toBe("compose");
    expect((await instance(object)).machineCalls).toEqual([]);
    expect(await publish(object, ana, input)).toEqual(ref);
    expect(await driverOf(object, "api")).toBe("site");
    expect((await instance(object)).machineCalls).toEqual([]);
    await routed(object, "api");
    expect((await op(object, ana, "release.activate", ref)).body.data?.["state"]).toBe("cleanup");
    await runInDurableObject(stub(object), (kitshn) => kitshn.online.add("box"));
    expect((await op(object, ana, "release.activate", ref)).body.data?.["state"]).toBe("confirmed");
    expect((await instance(object)).machineCalls).toEqual(
      Array(2).fill('box api compose.retire_release {"project":"api","release":"v1"}'),
    );
  });

  it("keeps machine placement on the original Compose machine, and refuses a different one", async () => {
    const object = await seed();
    const input = toSite("api", ["api.example.com"]);
    const request = { ...input, manifest: { ...input.manifest, runsOn: "leaf-box" } };
    expect((await op(object, ana, "release.deploy", request)).body.error?.code).toBe("invalid");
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
    expect((await op(object, ana, "release.deploy", request)).body.error?.code).toBe("offline");
    await runInDurableObject(stub(object), (machine) => machine.online.add("box"));
    const plan = await op(object, ana, "release.deploy", request);
    expect(plan.body.data).toMatchObject({ placeId: "box", state: "staging" });
    expect(await driverOf(object, "api")).toBe("compose");
  });

  async function stageMachineMove(object: string) {
    await runInDurableObject(stub(object), (machine, state) => {
      machine.online.add("box");
      machine.tunnels.set("box", "tunnel-1");
      const sql = state.storage.sql;
      putMember(sql, {
        id: "leaf-box",
        kind: "leaf",
        verifier: "place",
        externalId: "box",
        body: { name: "box" },
      });
      addMemberEdge(sql, DEPLOY_SET_ID, "leaf-box");
      for (const plugin of ["compose", "site"]) {
        const report = [
          {
            cardId: "api",
            hostname: "api.example.com",
            service: { kind: "port", port: 4000 },
            ...(plugin === "site" ? { siteSocket: "/site.sock" } : {}),
          },
        ];
        putPluginKv(
          sql,
          DAEMON_EXPOSURES_KIND,
          "box/" + plugin,
          new TextEncoder().encode(JSON.stringify(report)).buffer as ArrayBuffer,
        );
      }
    });
    const basic = toSite("api", ["api.example.com"]);
    const request = { cardId: basic.cardId, manifest: { ...basic.manifest, runsOn: "leaf-box" } };
    const planned = await op(object, ana, "release.deploy", request);
    expect(planned.body.data).toMatchObject({ placeId: "box", state: "staging" });
    const ref = { cardId: "api", revision: planned.body.data?.["revision"] };
    const activate = () => op(object, ana, "release.activate", { ...ref, manifest: request.manifest });
    return { activate, request, ref };
  }

  it("rechecks eligibility after readiness and before the machine switches revisions", async () => {
    const object = await seed();
    const { activate } = await stageMachineMove(object);
    await runInDurableObject(stub(object), (machine, state) => {
      machine.duringMachineCall = () => removeMemberEdge(state.storage.sql, DEPLOY_SET_ID, "leaf-box");
    });
    expect((await activate()).body.error?.code).toBe("refused");
    expect((await instance(object)).machineCalls.map((call) => call.split(" ")[2])).toEqual([
      "compose.release_identity",
      "site.releases",
      "site.release_ready",
    ]);
    expect(await driverOf(object, "api")).toBe("compose");
  });

  it.each(["ingress", "tunnel", "service", "gate", "eligibility"])(
    "keeps Compose after a change to %s",
    async (change) => {
      const object = await seed();
      const { activate, ref } = await stageMachineMove(object);
      expect((await activate()).body.data?.["state"]).toBe("routing");
      await routed(object, "api");
      if (change === "ingress") {
        expect((await op(object, ana, "place.set_ingress", { placeId: "box", ingress: "lan" })).body.ok).toBe(
          true,
        );
      } else if (change === "tunnel") {
        await runInDurableObject(stub(object), (machine) => {
          machine.tunnels.set("box", "tunnel-2");
        });
      } else if (change === "service" || change === "gate") {
        await inDb(object, (sql) =>
          putPluginKv(
            sql,
            DAEMON_EXPOSURES_KIND,
            "box/site",
            new TextEncoder().encode(
              JSON.stringify([
                {
                  cardId: "api",
                  hostname: "api.example.com",
                  service: { kind: "port", port: change === "gate" ? 4567 : 4000 },
                  siteSocket: change === "gate" ? "/site.sock" : "/another.sock",
                },
              ]),
            ).buffer as ArrayBuffer,
          ),
        );
      } else {
        expect(
          (
            await op(object, ana, "member.set", {
              memberId: DEPLOY_SET_ID,
              kind: "set",
              name: DEPLOY_SET_NAME,
              memberIds: [],
            })
          ).body.ok,
        ).toBe(true);
      }
      expect((await op(object, ana, "release.activate", ref)).body.error?.code).toBe("refused");
      expect((await instance(object)).machineCalls.join(" ")).not.toContain("compose.retire_release");
    },
  );

  it("recovers a lost machine activation and waits for the Site socket before retiring Compose", async () => {
    const object = await seed();
    const states: string[] = [];
    await runInDurableObject(stub(object), (machine, state) => {
      machine.loseActivationReply = true;
      const publish = machine.publish.bind(machine);
      machine.publish = (events) => {
        for (const { event } of events)
          if (event.type === "graph.changed")
            states.push(
              state.storage.sql
                .exec<{ state: string }>("SELECT state FROM site_releases WHERE card_id='api'")
                .one().state,
            );
        publish(events);
      };
    });
    const { activate, request, ref } = await stageMachineMove(object);
    expect((await activate()).body.error?.code).toBe("offline");
    expect(await driverOf(object, "api")).toBe("compose");
    expect((await op(object, ana, "release.deploy", request)).body.data?.["state"]).toBe("activating");
    expect((await activate()).body.data?.["state"]).toBe("routing");
    expect((await instance(object)).machineCalls.join(" ")).not.toContain("compose.retire_release");
    await routed(object, "api");
    expect((await op(object, ana, "release.activate", ref)).body.data?.["state"]).toBe("confirmed");
    expect((await op(object, ana, "release.activate", ref)).body.data?.["state"]).toBe("confirmed");
    expect(states).toEqual(["staging", "activating", "routing", "cleanup", "confirmed"]);
    const calls = (await instance(object)).machineCalls.map((each) => each.split(" ")[2]);
    expect(calls).toEqual([
      "compose.release_identity",
      "site.releases",
      "site.release_ready",
      "site.activate_release",
      "site.activate_release",
      "site.releases",
      "compose.retire_release",
    ]);
  });

  it("resumes an interrupted local deployment and treats publishing A after B as a new release", async () => {
    const object = await seed();
    const input = toSite("web", ["web.example.com"]);
    const first = await publish(object, ana, input);
    await routed(object, "web");
    expect((await op(object, ana, "release.activate", first)).body.data?.["state"]).toBe("confirmed");
    const local = { cardId: "web", manifest: input.manifest };
    const a = await op(object, ana, "release.deploy", local);
    const ref = { cardId: "web", revision: a.body.data?.["revision"] };
    expect((await op(object, ana, "release.deploy", local)).body).toEqual(a.body);
    expect((await upload(object, ana, "web", ref.revision)).ok).toBe(true);
    expect((await op(object, ana, "release.activate", { ...ref, manifest: input.manifest })).body.ok).toBe(
      true,
    );
    expect((await op(object, ana, "release.deploy", local)).body.data?.["revision"]).toBe(ref.revision);
    await publish(object, ana, { ...input, requestId: "B", manifest: { ...input.manifest, key: "new" } });
    const next = await op(object, ana, "release.deploy", local);
    expect(next.body.data?.["state"]).toBe("staging");
    expect(next.body.data?.["revision"]).not.toBe(ref.revision);
  });
  it("never serves staged bytes or an old path after the pointer changes", async () => {
    const object = await seed();
    const input = toSite("web", ["web.example.com"]);
    const ref = await publish(object, ana, input);
    await routed(object, "web");
    expect((await op(object, ana, "release.activate", ref)).body.data?.["state"]).toBe("confirmed");
    const retired = await deletes(object);
    const read = () =>
      inDb(object, (sql) =>
        resolveContent(
          sql,
          { kind: "host", hostname: "web.example.com", pathname: "/index.html" },
          {
            login: {
              email: "ana@example.com",
              token: "fixture",
              expiresAt: Math.floor(Date.now() / 1000) + 300,
              issuedAt: Math.floor(Date.now() / 1000),
              passkey: false,
            },
            now: Date.now(),
          },
        ),
      );
    expect(await read()).toMatchObject({ keys: ["site-releases/web/" + ref.revision + "/index.html"] });
    expect(await read()).not.toHaveProperty("fallbackKey");
    for (const fallback of ["missing.html", "../index.html", "_kitshn/login.html", "main.js"]) {
      const failed = await op(object, ana, "release.deploy", {
        ...input,
        requestId: "invalid",
        manifest: { ...input.manifest, spa: { fallback } },
      });
      expect(failed.body.ok).toBe(false);
    }
    const next = {
      ...input,
      requestId: "next",
      manifest: {
        ...input.manifest,
        spa: { fallback: "shell.html" },
        files: [
          { ...input.manifest.files[0]!, path: "_redirects" },
          ...input.manifest.files,
          { ...input.manifest.files[0]!, path: "shell.html" },
        ],
        active: { kv: true },
      },
    };
    const plan = await op(object, ana, "release.deploy", next);
    const revision = plan.body.data?.["revision"];
    expect((await upload(object, ana, "web", revision)).ok).toBe(true);
    expect((await upload(object, ana, "web", revision, "hello", "_redirects")).ok).toBe(true);
    expect((await upload(object, ana, "web", revision, "hello", "shell.html")).ok).toBe(true);
    expect(await read()).not.toHaveProperty("fallbackKey");
    expect(await read()).not.toHaveProperty("redirectsFile");
    expect(await read()).toMatchObject({ keys: ["site-releases/web/" + ref.revision + "/index.html"] });
    expect(
      (await op(object, ana, "release.activate", { cardId: "web", revision, manifest: input.manifest })).body
        .ok,
    ).toBe(false);
    expect(
      (await op(object, ana, "release.activate", { cardId: "web", revision, manifest: next.manifest })).body
        .ok,
    ).toBe(true);
    expect(await read()).toMatchObject({
      keys: ["site-releases/web/" + revision + "/index.html"],
      redirectsFile: "hello",
      fallbackKey: "site-releases/web/" + revision + "/shell.html",
    });
    expect((await op(object, ana, "release.activate", ref)).body.ok).toBe(false);
    expect(await deletes(object)).toEqual(retired);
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
      const moved = await op(object, ana, "release.deploy", toSite("web", ["web.example.com"]));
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
    const scoped = await op(object, shop, "release.deploy", toSite("web", ["web.example.com"]));
    expect(scoped.body.error?.code).toBe("refused");
    expect(scoped.body.askId).toBeUndefined();
    const foreign = await op(object, other, "release.deploy", toSite("web", ["web.example.com"]));
    expect(foreign.body.error).toMatchObject({
      code: "refused",
      message: expect.stringContaining("not a card that this repo deployed"),
    });
    expect(await deletes(object)).toEqual([]);
    expect(await driverOf(object, "web")).toBe("cf-worker");
  });

  it("holds the approver to the Room of the card and to no Wires", async () => {
    const object = await seed();
    const asked = await op(object, shop, "release.deploy", toSite("web", ["web.example.com"]));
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
    const moved = await op(object, ana, "release.deploy", toSite("web", ["web.example.com"]));
    expect(moved.body.error).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("open previews"),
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
    const foreign = await op(object, other, "release.deploy", toSite(migratedId, ["shop.example.com"]));
    expect(foreign.body.error?.code).toBe("refused");

    const asked = await op(object, shop, "release.deploy", toSite(migratedId, ["shop.example.com"]));
    expect(asked.status).toBe(202);
    const approved = await op(object, ana, "ask.answer", {
      askId: asked.body.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    });
    expect(approved.status).toBe(200);
    await publish(object, shop, toSite(migratedId, ["shop.example.com"]));
    expect(await driverOf(object, migratedId)).toBe("site");
    const workload = await inDb(object, (sql) => getCard(sql, migratedId)?.capabilities.workload?.config);
    expect(workload?.["repoId"]).toBe("777");
  });
});

describe("Site release recovery", () => {
  it("keeps the current revision until routing and failed retirement both finish", async () => {
    const object = await seed();
    const input = toSite("web", ["web.example.com"]);
    const first = await publish(object, ana, input);
    for (const [action, fields] of [
      ["card.delete", {}],
      ["card.remove_capability", { capability: "workload" }],
    ] as const) {
      const denied = await op(object, ana, action, { cardId: "web", ...fields });
      expect(denied.body.error?.message).toContain("Finish Site cleanup");
    }
    const next = () => op(object, ana, "release.deploy", { ...input, requestId: "next" });
    expect((await next()).body.error?.code).toBe("refused");
    await routed(object, "web");
    await runInDurableObject(stub(object), (machine) => {
      machine.account.fail = "namespaces/ns-cache";
    });
    expect((await op(object, ana, "release.activate", first)).body.data?.["state"]).toBe("cleanup");
    expect((await next()).body.error?.code).toBe("refused");
    expect((await op(object, ana, "release.deploy", input)).body.data).toMatchObject({
      revision: first.revision,
      state: "cleanup",
    });
    await runInDurableObject(stub(object), (machine) => {
      machine.account.fail = null;
    });
    expect((await op(object, ana, "release.activate", first)).body.data?.["state"]).toBe("confirmed");
    expect(await inDb(object, (sql) => sqlCfKv(sql).list("web" as never))).toEqual([]);
    expect((await next()).body.data?.["state"]).toBe("staging");
  });

  it("checks the original passkey proof again before retirement", async () => {
    const object = await seed();
    const input = toSite("web", ["web.example.com"]);
    const ops = ["release.deploy", "cf-app.teardown"];
    await inDb(object, (sql) => {
      putMember(sql, {
        id: "owner",
        kind: "leaf",
        verifier: "person",
        externalId: "owner@example.com",
        body: { name: "owner" },
      });
      putWire(sql, wire("other-owner", { who: "owner" }));
      putWire(sql, wire("w-owner", { ops }));
    });
    const asked = await op(object, shop, "release.deploy", input);
    const answered = await op(object, ana, "ask.answer", {
      askId: asked.body.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    });
    expect(answered.body.ok).toBe(true);
    const ref = await publish(object, shop, input);
    await routed(object, "web");
    await inDb(object, (sql) => putWire(sql, wire("w-owner", { ops, needsPasskey: true })));
    expect((await op(object, shop, "release.activate", ref)).body.error?.code).toBe("refused");
    expect(await deletes(object)).toEqual([]);
  });

  it("only Undo restores the deleted Site and its Active Site data", async () => {
    const object = await seed();
    const base = toSite("web", ["web.example.com"]);
    const input = { ...base, manifest: { ...base.manifest, active: { kv: true } } };
    const ref = await publish(object, ana, input);
    await routed(object, "web");
    expect((await op(object, ana, "release.activate", ref)).body.data?.["state"]).toBe("confirmed");
    expect(
      (await op(object, ana, "secrets.delete", { cardId: "web", key: "TOKEN", preview: false })).body.ok,
    ).toBe(true);
    const deleted = await op(object, ana, "card.delete", { cardId: "web" });
    expect(deleted.body.ok).toBe(true);
    const create = (extra: Record<string, unknown>) =>
      op(object, other, "deploy.ensure_card", {
        ...discover("web", ["other.example.com"]),
        suggest: { wires: [{ who: { kind: "everyone" }, level: "view" }] },
        ...extra,
      });
    for (const options of [{}, { releaseDigest: "a".repeat(64) }, { driver: "cf-worker" }]) {
      expect((await create(options)).body.error?.code).toBe("refused");
    }
    expect(await inDb(object, (sql) => getCard(sql, "web"))).toBeNull();
    expect(
      await inDb(object, (sql) =>
        resolveContent(
          sql,
          { kind: "host", hostname: "other.example.com", pathname: "/index.html" },
          { login: null, now: Date.now() },
        ),
      ),
    ).toEqual({ kind: "none" });
    expect(
      (await op(object, ana, "change.undo", { changeId: deleted.body.data?.["changeId"] })).body.ok,
    ).toBe(true);
    expect(await inDb(object, (sql) => activeSiteRevision(sql, "web"))).toBe(ref.revision);
    expect(await inDb(object, (sql) => getCard(sql, "web")?.capabilities.data?.config)).toMatchObject({
      kv: true,
    });
  });

  it("reserves a legacy Site id after separate workload and card removal", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("legacy", {
          roomId: "deployments",
          placeId: PLACE_EDGE_ID,
          capabilities: { workload: { driver: "site", hostnames: ["legacy.example.com"] } },
        }),
      ),
    );
    expect(
      (await op(object, ana, "card.remove_capability", { cardId: "legacy", capability: "workload" })).body.ok,
    ).toBe(true);
    expect((await op(object, ana, "card.delete", { cardId: "legacy" })).body.ok).toBe(true);
    const recreate = await op(object, other, "deploy.ensure_card", discover("legacy", ["other.example.com"]));
    expect(recreate.body.error?.code).toBe("refused");
  });

  it("blocks preview recreation during retention and while the purge owns the data", async () => {
    const object = await seed();
    const input = { cardId: "web", pr: 7, hostname: "preview.example.com" };
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("web-pr-7", {
          roomId: "deployments",
          placeId: PLACE_EDGE_ID,
          links: [{ relation: "preview_of", toCardId: "web", config: { pr: 7 } }],
          capabilities: { workload: { driver: "site", hostnames: [input.hostname] }, data: { kv: true } },
        }),
      ),
    );
    expect((await op(object, ana, "deploy.preview_remove", input)).body.ok).toBe(true);
    const recreate = () => op(object, ana, "deploy.preview_ensure", input);
    expect((await recreate()).body.error?.code).toBe("refused");
    expect(
      await inDb(object, (sql) => claimSitePurge(sql, "web-pr-7", Date.now() + SITE_RETENTION_MS + 1)),
    ).toBe(true);
    expect((await recreate()).body.error?.code).toBe("refused");
  });

  it.each([PLACE_EDGE_ID, "box"])(
    "reuses a deleted id only after its storage on %s is purged",
    async (placeId) => {
      const object = await seed();
      await inDb(object, (sql) =>
        putCard(
          sql,
          card("legacy", {
            roomId: "deployments",
            placeId,
            capabilities: { workload: { driver: "site" }, data: { kv: true } },
          }),
        ),
      );
      expect((await op(object, ana, "card.delete", { cardId: "legacy" })).body.ok).toBe(true);
      const create = () => op(object, other, "deploy.ensure_card", discover("legacy", ["new.example.com"]));
      expect((await create()).body.error?.code).toBe("refused");
      expect(
        await runInDurableObject(stub(object), (machine) =>
          machine.purgeDeletedSites(Date.now() + SITE_RETENTION_MS + 1),
        ),
      ).toEqual(["legacy"]);
      const result = await create();
      if (placeId === PLACE_EDGE_ID) {
        expect(result.body.data?.["created"]).toBe(true);
        expect(await inDb(object, (sql) => activeSiteRevision(sql, "legacy"))).toBe("");
      } else {
        expect(result.body.error?.code).toBe("refused");
      }
    },
  );

  it("refuses a KV replacement during the Worker deployment lookup before any delete", async () => {
    const object = await seed();
    const ref = await publish(object, ana, toSite("web", ["web.example.com"]));
    await routed(object, "web");
    await runInDurableObject(stub(object), (kitshn, state) => {
      const original = kitshn.account.call;
      Object.assign(kitshn.account, {
        call: (...args: Parameters<typeof original>) => {
          if (args[0] === "GET" && args[1].endsWith("/deployments"))
            sqlCfKv(state.storage.sql).put("web" as never, "CACHE", "new-id");
          return original(...args);
        },
      });
    });
    expect((await op(object, ana, "release.activate", ref)).body.data?.["state"]).toBe("cleanup");
    expect(await deletes(object)).toEqual([]);
    expect(await inDb(object, (sql) => sqlCfKv(sql).get("web" as never, "CACHE"))).toBe("new-id");
  });

  it("replans an unchanged local artifact after the audience changes", async () => {
    const object = await seed();
    const { cardId, manifest } = toSite("web", ["web.example.com"]);
    const plan = () => op(object, ana, "release.deploy", { cardId, manifest });
    const first = (await plan()).body.data!;
    const ref = { cardId, revision: first["revision"] };
    expect((await upload(object, ana, cardId, ref.revision)).ok).toBe(true);
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("new-reader", { who: "repo:acme/other", targetKind: "card", targetId: cardId, level: "view" }),
      ),
    );
    expect((await op(object, ana, "release.activate", { ...ref, manifest })).body.error?.code).toBe(
      "refused",
    );
    const fresh = (await plan()).body.data!;
    expect(fresh["revision"]).not.toBe(ref.revision);
    expect((await plan()).body.data).toEqual(fresh);
    expect((await upload(object, ana, cardId, fresh["revision"])).ok).toBe(true);
    expect(
      (await op(object, ana, "release.activate", { cardId, revision: fresh["revision"], manifest })).body
        .data?.["state"],
    ).toBe("routing");
  });
});
