// A recipe that moves an existing `cf-worker` or `compose` card to `site()` (`release.deploy`): skipped for a pull
// request run, refused for everyone, for a Wire of only `deploy.ensure_card`, for another repo, for a bad or foreign
// Worker script and while previews run; an Ask on the Room of the card that names the move and what it deletes, an
// approver held to that Room, and after approval the same card as a site, with its Room, Wires and keys, and the old
// Worker script, its KV namespaces or the Compose project retired.
import type { RequestView } from "@kitshn/core";
import { keptRequests } from "../src/v3/kernel/standing.ts";
import { DAEMON_EXPOSURES_KIND } from "../src/v3/kernel/hosts.ts";
import { resolveContent } from "../src/v3/kernel/content.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import {
  activeSiteRevision,
  openMoves,
  routeEvidence,
  unconfirmedWaits,
  nextLook,
  unconfirmed,
} from "../src/v3/kernel/release-store.ts";
import { nextPrune } from "../src/v3/kernel/site-prune.ts";
import { captureCapabilitySync, dataSync, noteHandOver } from "../src/v3/kernel/capability-sync.ts";
import { claimSitePurge, SITE_RETENTION_MS } from "../src/v3/kernel/site-retention.ts";
import { copiedRows } from "./copy.ts";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { DEPLOY_SET_ID, DEPLOY_SET_NAME, KITSHN_ROOM_ID, PLACE_EDGE_ID } from "@kitshn/core";
import type { SiteSettings } from "@kitshn/core/active-site";
import { describe, expect, it, vi } from "vitest";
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
  type Card,
  type Wire,
  deleteCard,
  forgetWaiting,
  markCapabilityDesired,
  pendingCapabilitySync,
  totalChanges,
  waitingSettings,
  patchCapabilityConfig,
} from "../src/v3/db/store.ts";
import { sqlCfKv } from "../src/v3/plugins/sql.ts";
import { card } from "../src/v3/db/testkit.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER, type TestEnv } from "./v3-kernel-worker.ts";
import { until } from "./wait.ts";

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
        ...Object.fromEntries(new Headers(init.headers)),
        [TEST_OBJECT_HEADER]: object,
        ...(who === null ? {} : { [TEST_IDENTITY_HEADER]: JSON.stringify({ passkeyApp: false, ...who }) }),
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
  return [...kitshn.account.calls, ...kitshn.workers.calls].filter((call) => call.startsWith("DELETE"));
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
  expect(result.body, JSON.stringify(result.body)).toMatchObject({ ok: true, data: { state: "staging" } });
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

/** What the page of a request shows at first. */
const linesOf = ({ decision }: RequestView) =>
  decision!.lines.filter(({ kind }) => kind !== "detail").map(({ text }) => text);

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
    const view = (await (await call(object, ana, `/api/asks/${asked.body.askId}`)).json()) as RequestView;
    expect(view.text).toBe("move Storefront to a Site at https://web.example.com");
    expect(view.target).toBe("card:web");
    expect(linesOf(view)).toEqual([
      "cf-worker → site on kitshn itself. Keep the Room and its Wires.",
      "Retire Worker script kitshn-web (deployment-one)",
      "Permanently delete KV namespace CACHE (ns-cache)",
      "Permanently delete any Durable Object data of the Worker",
      "Publishes 1 file.",
    ]);
    expect((await inDb(object, (sql) => getCard(sql, "web")))?.capabilities.workload?.config["driver"]).toBe(
      "cf-worker",
    );

    const answered = await op(object, ana, "ask.answer", {
      askId: asked.body.askId,
      answer: "approve",
      duration: "once",
    });
    expect(answered.body.ok).toBe(true);
    await until(async () =>
      (await runInDurableObject(stub(object), (instance) => instance.reruns)).includes("777 9001"),
    );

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
    const plan = () =>
      op(object, shop, "release.deploy", {
        ...input,
        manifest: { ...input.manifest, active },
      });
    // An approval can authorize the deployment but cannot accompany a future unattended hook.
    const refused = await plan();
    expect(refused.status).toBe(403);
    expect(refused.body.error?.message).toContain("site.hook");
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-hook", {
          targetKind: "card",
          targetId: "api",
          who: "repo:acme/shop",
          level: "use",
          ops: ["site.hook"],
        }),
      ),
    );
    const store = active.hooks.submit.turnstile.secretStore;
    store.storeId = "api";
    const interactiveSecret = await plan();
    expect(interactiveSecret.status).toBe(403);
    expect(interactiveSecret.body.error?.message).toContain("TOKEN");
    store.storeId = "web";
    const asked = await plan();
    expect(asked.status).toBe(202);
    const view = (await (await call(object, ana, `/api/asks/${asked.body.askId}`)).json()) as RequestView;
    expect(view.names).toMatchObject({ target: "Storefront" });
    expect(linesOf(view)).toContain("Permanently delete any Durable Object data of the Worker");
    const says = (kind: string) =>
      view.decision!.lines.filter((line) => line.kind === kind).map(({ text }) => text);
    expect(says("final")).toContain("Permanently delete KV namespace CACHE (ns-cache)");
    expect(says("decides")).toEqual([
      "Publishes 1 file.",
      "Hook submit: Whoever may use the app can make it send a POST to api at the path /submit. It checks visitors with Turnstile, with the key TOKEN of Storefront",
    ]);
    expect(says("detail")).toEqual(
      expect.arrayContaining([
        "Hook submit · Works with the access of: acme/shop",
        "Stays as it is: the address web.example.com",
      ]),
    );
    const caller = (await (await call(object, shop, `/api/asks/${asked.body.askId}`)).json()) as RequestView;
    expect(caller.decision).toBeUndefined();
  });

  it("identifies a Compose move in the Inbox even when only the Room needs approval", async () => {
    const object = await seed();
    const asked = await op(object, shop, "release.deploy", toSite("api", ["api.example.com"]));
    expect(asked.status).toBe(202);
    const view = (await (await call(object, ana, `/api/asks/${asked.body.askId}`)).json()) as RequestView;
    expect(view.text).toBe("move api to a Site at https://api.example.com");
    expect(linesOf(view)).toEqual(
      expect.arrayContaining([
        "compose → site on kitshn itself. Keep the Room and its Wires.",
        "Retire Compose project api (v1)",
        "Keep the volumes.",
      ]),
    );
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

  it("keeps the original release recoverable when a GitHub rerun builds different bytes", async () => {
    const object = await seed();
    const input = { ...toSite("web", ["web.example.com"]), requestId: "github-123" };
    const first = await op(object, ana, "release.deploy", input);
    expect(first.body.data?.["state"]).toBe("staging");
    const changed = await op(object, ana, "release.deploy", {
      ...input,
      manifest: {
        ...input.manifest,
        files: input.manifest.files.map((file) => ({ ...file, sha256: "a".repeat(64) })),
      },
    });
    expect(changed.body.error?.message).toContain("new workflow run");
    expect((await op(object, ana, "release.deploy", input)).body).toEqual(first.body);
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
    const inspect = async () =>
      (
        await op(object, ana, "state.readiness", {
          _passive: true,
          call: { op: "release.activate", input: ref },
        })
      ).body.data;
    expect(await inspect()).toMatchObject({ decision: "needs-input", reason: "staging", observedAt: null });
    expect((await op(object, ana, "release.deploy", input)).body).toEqual(first.body);
    expect((await upload(object, ana, "api", ref.revision, "wrong")).ok).toBe(false);
    expect((await op(object, ana, "release.activate", { ...ref, manifest: input.manifest })).body.ok).toBe(
      false,
    );
    expect(await driverOf(object, "api")).toBe("compose");
    expect((await instance(object)).machineCalls).toEqual([]);
    expect(await publish(object, ana, input)).toEqual(ref);
    expect(await inspect()).toMatchObject({
      reason: "disconnected",
      unconfirmed: ["routing", "cleanup"],
      message: expect.stringContaining("machine agent"),
    });
    expect(await driverOf(object, "api")).toBe("site");
    expect((await instance(object)).machineCalls).toEqual([]);
    await routed(object, "api");
    const progress = async () => (await op(object, ana, "release.inspect", { cardId: "api" })).body.data;
    expect(await progress()).toMatchObject([{ ...ref, state: "routing" }]);
    expect((await op(object, ana, "release.activate", ref)).body.data?.["state"]).toBe("cleanup");
    expect(await progress()).toMatchObject([{ ...ref, state: "cleanup" }]);
    expect(await inspect()).toMatchObject({
      reason: "disconnected",
      observedAt: expect.any(Number),
      unconfirmed: ["cleanup"],
    });
    await runInDurableObject(stub(object), (kitshn) => kitshn.online.add("box"));
    expect((await op(object, ana, "release.activate", ref)).body.data?.["state"]).toBe("confirmed");
    expect(await inspect()).toMatchObject({ decision: "complete", reason: "confirmed", unconfirmed: [] });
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

  it("finds a live machine Site again, until site.rollback switches the files on the machine", async () => {
    const object = await seed();
    const { activate, request, ref } = await stageMachineMove(object);
    expect((await activate()).body.data?.["state"]).toBe("routing");
    await routed(object, "api");
    expect((await op(object, ana, "release.activate", ref)).body.data?.["state"]).toBe("confirmed");
    const again = async () => (await op(object, ana, "release.deploy", request)).body.data;
    expect(await again()).toMatchObject({ revision: ref.revision, state: "confirmed" });
    await runInDurableObject(stub(object), (machine) => {
      machine.siteRevision = "20260101000000000-rolledback";
    });
    expect(await again()).toMatchObject({ state: "staging" });
  });
  it("reports a staged machine release offline without sending a command", async () => {
    const object = await seed();
    const { ref } = await stageMachineMove(object);
    await runInDurableObject(stub(object), (machine) => {
      machine.online.delete("box");
    });
    const before = [...(await instance(object)).machineCalls];
    const result = await op(object, ana, "state.readiness", {
      _passive: true,
      call: { op: "release.activate", input: ref },
    });
    expect(result.body.data).toMatchObject({ reason: "disconnected" });
    expect((await instance(object)).machineCalls).toEqual(before);
  });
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
        // A machine of before 3.0 that is only on the local network.
        await inDb(object, (sql) =>
          patchCapabilityConfig(sql, "box", "place", (config) => ({ ...config, lanCards: ["api"] })),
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
              remove: ["leaf-box"],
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
    // The alarm confirms a routed release, and a confirmed release is no longer an interrupted one.
    await runInDurableObject(stub(object), (kitshn) => kitshn.stopReconciler());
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

describe("the addresses that a deploy names", () => {
  const OLD = "web.example.com";
  const plant = (object: string, id: string, workload: Record<string, unknown>, more = {}) =>
    inDb(object, (sql) =>
      putCard(
        sql,
        card(id, {
          name: `The ${id} app`,
          roomId: "deployments",
          placeId: PLACE_EDGE_ID,
          capabilities: { workload: workload as never, ...more },
        }),
      ),
    );
  const worker = { driver: "cf-worker", status: "online" };
  const config = async (object: string, id: string) =>
    (await inDb(object, (sql) => getCard(sql, id)))!.capabilities.workload!.config;
  const deployWorker = (object: string, who: Identity, cardId: string, hostnames?: string[]) =>
    op(object, who, "cf-app.deploy", {
      cardId,
      module: "export default {}",
      ...(hostnames === undefined ? {} : { hostnames }),
    });
  /** What kitshn keeps at Cloudflare for a hostname. */
  const objectsOf = (object: string, host: string) =>
    inDb(object, (sql) =>
      sql
        .exec<{ kind: string }>(
          "SELECT DISTINCT kind FROM cf_objects WHERE desired IS NOT NULL AND (key LIKE ?1 OR desired LIKE ?1) ORDER BY kind",
          `%${host}%`,
        )
        .toArray()
        .map((row) => row.kind),
    );

  it("frees an address once a Worker names others, with its DNS record and Access app", async () => {
    const object = await seed();
    await plant(object, "web", {
      ...worker,
      script: "kitshn-web",
      address: OLD,
      hostnames: [OLD],
    });
    await plant(object, "next", { ...worker, script: "kitshn-next" });
    await inDb(object, (sql) =>
      putWire(sql, wire("w-shop-next", { targetId: "next", targetKind: "card", who: "repo:acme/shop" })),
    );
    await inDb(object, (sql) => {
      for (const id of ["w-shop-web", "w-shop-room"]) deleteWire(sql, id);
    });

    // A deploy that names no address changes nothing.
    expect((await deployWorker(object, ana, "web")).body.ok).toBe(true);
    expect(await config(object, "web")).toMatchObject({ address: OLD, hostnames: [OLD] });
    await until(async () => (await routeScript(object, OLD)) === "kitshn-web");
    expect(await objectsOf(object, OLD)).toEqual(expect.arrayContaining(["access_app", "dns"]));

    // The refusal names the card that holds the address, but only to a caller who may see it.
    const text = `Hostname ${OLD} is already in use.`;
    expect((await deployWorker(object, ana, "next", [OLD])).body.error?.message).toBe(
      `${text} The card The web app (web) holds it.`,
    );
    expect((await deployWorker(object, shop, "next", [OLD])).body.error?.message).toBe(text);
    expect((await op(object, ana, "release.deploy", toSite("api", [OLD]))).body.error?.message).toBe(
      `${text} The card The web app (web) holds it.`,
    );

    expect((await deployWorker(object, ana, "web", ["new.example.com"])).body.ok).toBe(true);
    expect(await config(object, "web")).toMatchObject({
      address: "new.example.com",
      hostnames: ["new.example.com"],
    });
    await until(async () => (await objectsOf(object, OLD)).length === 0);
    expect((await deployWorker(object, ana, "next", [OLD])).body.ok).toBe(true);
    await until(async () => (await routeScript(object, OLD)) === "kitshn-next");
  });

  it("frees the addresses that a Site release leaves out, also those of an imported page", async () => {
    const object = await seed();
    const copy = { driver: "site", hostname: OLD, address: OLD };
    await plant(object, "web", copy, { "external:kitshn2": { type: "page", address: OLD } });
    await plant(object, "next", { driver: "site" });
    const { hostnames: _none, ...unnamed } = toSite("web", []).manifest;
    await publish(object, ana, { ...toSite("web", []), manifest: unnamed as never });
    expect(await config(object, "web")).toMatchObject({ hostname: OLD, address: OLD });
    expect((await op(object, ana, "release.deploy", toSite("next", [OLD]))).body.error?.code).toBe("refused");

    await publish(object, ana, { ...toSite("web", ["new.example.com"]), requestId: "second" });
    expect(await config(object, "web")).toEqual({
      driver: "site",
      status: "online",
      appKey: "app",
      hostnames: ["new.example.com"],
      address: "new.example.com",
    });
    await publish(object, ana, toSite("next", [OLD]));
    expect((await config(object, "next"))["address"]).toBe(OLD);
  });

  it("frees the addresses that a Compose deploy and a preview leave out, with their DNS records", async () => {
    const object = await seed();
    const workload = (host: string) => ({ driver: "compose", address: host });
    await inDb(object, (sql) => {
      const service = { kind: "port", port: 4000 };
      const report = [
        { cardId: "api", hostname: "new.example.com", service },
        { cardId: "api-pr-7", hostname: "pr.example.com", service },
      ];
      putPluginKv(
        sql,
        DAEMON_EXPOSURES_KIND,
        "box/compose",
        new TextEncoder().encode(JSON.stringify(report)).buffer as ArrayBuffer,
      );
      const put = (id: string, host: string, links: Card["links"]) =>
        putCard(
          sql,
          card(id, {
            roomId: "deployments",
            placeId: "box",
            capabilities: { workload: workload(host) },
            links,
          }),
        );
      put("api", "api.example.com", []);
      put("api-pr-7", "pr.example.com", [{ relation: "preview_of", toCardId: "api", config: { pr: 7 } }]);
    });
    await runInDurableObject(stub(object), (kitshn) => {
      kitshn.tunnels.set("box", "tunnel-1");
      kitshn.tunnelZone = "example.com";
      kitshn.sessionGrant = {
        kind: "session",
        jobId: crypto.randomUUID(),
        placeId: "box",
        pass: "a".repeat(43),
        expiresAt: Date.now() + 60_000,
        direct: "wss://box.example.com",
        relay: "wss://kit.example.com",
      } as never;
    });
    const deploy = (hostname: string) =>
      op(object, ana, "deploy.start", {
        cardId: "api",
        key: "a".repeat(43),
        hostnames: [hostname],
        bundle: {},
      });
    expect((await op(object, ana, "card.set_data", { cardId: "api", notes: "x" })).body.ok).toBe(true);
    await until(async () => (await objectsOf(object, "api.example.com")).includes("dns"));

    expect((await deploy("new.example.com")).body).toMatchObject({ ok: true });
    expect(await config(object, "api")).toMatchObject({ address: "new.example.com" });
    await until(async () => (await objectsOf(object, "api.example.com")).length === 0);

    const preview = { cardId: "api", pr: 7, hostname: "pr-7.example.com" };
    expect((await op(object, ana, "deploy.preview_ensure", preview)).body).toMatchObject({ ok: true });
    expect(await config(object, "api-pr-7")).toEqual({
      driver: "compose",
      status: "online",
      address: "pr-7.example.com",
      hostnames: ["pr-7.example.com"],
      project: "api-pr-7",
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
      message: expect.stringContaining("belongs to another Card"),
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

  it("names the next step that fits the driver of a card that cannot take a Site release, and converts none", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      // An imported folder site: its address lives in an external capability, and it has no workload.
      putCard(
        sql,
        card("imported", {
          roomId: "deployments",
          capabilities: { "external:kitshn2": { kind: "site.static", address: "imported.example.com" } },
        }),
      );
      putCard(
        sql,
        card("shared", {
          roomId: "deployments",
          placeId: PLACE_EDGE_ID,
          capabilities: { workload: { driver: "site", file: "report.pdf" } },
        }),
      );
      putCard(
        sql,
        card("svc", {
          roomId: "deployments",
          placeId: "box",
          capabilities: { workload: { driver: "service" } },
        }),
      );
    });
    const local = (cardId: string) => {
      const input = toSite(cardId, []);
      return { ...input, manifest: { ...input.manifest, move: false } };
    };
    const message = async (input: ReturnType<typeof toSite>) => {
      const refused = await op(object, ana, "release.deploy", input);
      expect(refused.body.error?.code, JSON.stringify(refused.body)).toBe("invalid");
      return refused.body.error!.message;
    };
    const imported = await message(local("imported"));
    expect(imported).toContain("imported has no Site workload");
    expect(imported).toContain("kitshn does not convert it");
    expect(imported).toContain("card.set_capability");
    // Removing card only helps a GitHub Actions run of a Compose or Worker app, so it is not the advice here.
    expect(imported).not.toContain("remove card");
    expect(await message(local("shared"))).toContain("serves one shared file");
    expect(await message(local("svc"))).toContain("moves only Compose and Worker apps");
    const named = await message(local("api"));
    expect(named).toContain("api runs compose");
    expect(named).toContain("GitHub Actions run");
    expect(named).toContain("A local deploy cannot move it");
    // The refusals changed nothing.
    expect(await driverOf(object, "imported")).toBeUndefined();
    expect(await driverOf(object, "api")).toBe("compose");
    expect(await deletes(object)).toEqual([]);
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
      expect(denied.body.error?.message).toContain("Deploy it again, which removes that one.");
    }
    await routed(object, "web");
    await runInDurableObject(stub(object), (machine) => {
      machine.account.fail = "namespaces/ns-cache";
    });
    expect((await op(object, ana, "release.activate", first)).body.data?.["state"]).toBe("cleanup");
    expect((await op(object, ana, "release.deploy", input)).body.data).toMatchObject({
      revision: first.revision,
      state: "cleanup",
    });
    await runInDurableObject(stub(object), (machine) => {
      machine.account.fail = null;
    });
    expect((await op(object, ana, "release.activate", first)).body.data?.["state"]).toBe("confirmed");
    expect(await inDb(object, (sql) => sqlCfKv(sql).list("web" as never))).toEqual([]);
  });

  /** Activates a release until nothing changes any more. */
  const finish = async (object: string, who: Identity, ref: { cardId: string }) => {
    await routed(object, ref.cardId);
    return (await op(object, who, "release.activate", ref)).body.data?.["state"];
  };
  const removals = async (object: string) =>
    (await instance(object)).machineCalls.filter((each) => each.includes("compose.retire_release")).length;
  /** Somebody deploys the Worker again, outside of kitshn. */
  const deployAgain = (object: string) =>
    runInDurableObject(stub(object), ({ account }) => {
      const { call } = account;
      const again: typeof call = (method, path, body) =>
        path.endsWith("/deployments")
          ? (Promise.resolve({ deployments: [{ id: "deployment-two" }] }) as never)
          : call(method, path, body);
      Object.assign(account, { call: again });
    });

  // After each of these, nobody can go on with the release that moved the app.
  it.each<[string, (sql: SqlStorage) => void]>([
    [
      "somebody else may open the Site",
      (sql) => putWire(sql, wire("w-new", { who: "everyone", level: "view" })),
    ],
    ["its deployer lost a share", (sql) => deleteWire(sql, "w-shop-room")],
    [
      "the Card went into another Room",
      (sql) => putCard(sql, { ...getCard(sql, "web")!, roomId: "elsewhere" }),
    ],
  ])("lets the next deploy remove the app from before when %s", async (_, change) => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-shop-room", { targetId: "deployments", who: "repo:acme/shop" })),
    );
    const input = toSite("web", ["web.example.com"]);
    const first = await publish(object, shop, input);
    await inDb(object, change);
    const stuck = await op(object, shop, "release.activate", first);
    expect(stuck.body.error?.message).toContain("Plan a new release");
    const second = await publish(object, ana, { ...input, requestId: "next" });
    expect(await deletes(object)).toEqual([]);
    expect(await finish(object, ana, second)).toBe("confirmed");
    expect(await deletes(object)).toHaveLength(2);
    const third = await publish(object, ana, { ...input, requestId: "third" });
    expect(await finish(object, ana, third)).toBe("confirmed");
    expect(await deletes(object)).toHaveLength(2);
  });

  it("deploys while the machine of the app from before is away, and forgets that app when the machine goes", async () => {
    const object = await seed();
    const input = toSite("api", ["api.example.com"]);
    for (const requestId of ["one", "two"])
      expect(await finish(object, ana, await publish(object, ana, { ...input, requestId }))).toBe("cleanup");
    expect(await removals(object)).toBe(2);
    expect((await op(object, ana, "card.delete", { cardId: "api" })).body.ok).toBe(false);
    const gone = await op(object, ana, "card.delete", { cardId: "box" });
    expect(await finish(object, ana, await publish(object, ana, { ...input, requestId: "three" }))).toBe(
      "confirmed",
    );
    expect(await removals(object)).toBe(2);
    // The machine comes back with an Undo, and so does what it still has to remove.
    await op(object, ana, "change.undo", { changeId: gone.body.data!["changeId"] });
    expect((await op(object, ana, "card.delete", { cardId: "api" })).body.ok).toBe(false);
    await runInDurableObject(stub(object), (kitshn) => kitshn.online.add("box"));
    expect(await finish(object, ana, await publish(object, ana, { ...input, requestId: "four" }))).toBe(
      "confirmed",
    );
    expect(await removals(object)).toBe(3);
    expect((await op(object, ana, "card.delete", { cardId: "api" })).body.ok).toBe(true);
  });

  it("cleans up older versions meanwhile, and still knows what the move left", async () => {
    const object = await seed();
    const input = toSite("api", ["api.example.com"]);
    const refs = [];
    for (const requestId of ["one", "two", "three", "four"]) {
      refs.push(await publish(object, ana, { ...input, requestId }));
      expect(await finish(object, ana, refs.at(-1)!)).toBe("cleanup");
    }
    const later = Date.now() + 40 * 24 * 60 * 60 * 1000;
    let passes = 0;
    while ((await inDb(object, nextPrune)) !== null && passes < 9)
      await runInDurableObject(stub(object), (kitshn) => kitshn.pruneReleases(later + 60_000 * passes++));
    expect(passes).toBeLessThan(5);
    const left = await inDb(object, (sql) =>
      sql.exec("SELECT revision FROM site_releases WHERE card_id='api' ORDER BY revision").toArray(),
    );
    const [move, , before, live] = refs;
    expect(left.map(({ revision }) => revision)).toEqual([move, before, live].map((ref) => ref!.revision));
    const copied = await inDb(object, (sql) => copiedRows(sql).site_releases.map(({ revision }) => revision));
    expect(copied).toContain(move!.revision);
    await runInDurableObject(stub(object), (kitshn) => kitshn.online.add("box"));
    expect(await finish(object, ana, live!)).toBe("confirmed");
    expect((await op(object, ana, "card.delete", { cardId: "api" })).body.ok).toBe(true);
  });

  it("removes the app from before once, also when the next version was staged before that", async () => {
    const object = await seed();
    const input = toSite("api", ["api.example.com"]);
    const first = await publish(object, ana, input);
    await routed(object, "api");
    const next = { ...input, requestId: "next" };
    const second = {
      cardId: "api",
      revision: (await op(object, ana, "release.deploy", next)).body.data!["revision"],
    };
    await upload(object, ana, "api", second.revision);
    await runInDurableObject(stub(object), (kitshn) => kitshn.online.add("box"));
    expect(await finish(object, ana, first)).toBe("confirmed");
    await runInDurableObject(stub(object), (kitshn) => kitshn.online.delete("box"));
    await op(object, ana, "release.activate", { ...second, manifest: next.manifest });
    expect(await finish(object, ana, second)).toBe("confirmed");
    expect(await removals(object)).toBe(1);
  });

  it("leaves a Worker that somebody deployed again after the move, and waits for nothing", async () => {
    const object = await seed();
    const input = toSite("web", ["web.example.com"]);
    const first = await publish(object, ana, input);
    await deployAgain(object);
    expect(await finish(object, ana, first)).toBe("confirmed");
    expect(await deletes(object)).toEqual([]);
    expect((await op(object, ana, "card.delete", { cardId: "web" })).body.error?.message).not.toContain(
      "cleanup",
    );
  });

  it("removes nothing for a repository that did not deploy the app", async () => {
    const object = await seed();
    const input = toSite("web", ["web.example.com"]);
    const first = await publish(object, ana, input);
    const theirs = { ...input, requestId: "theirs", manifest: { ...input.manifest, move: false } };
    expect(await finish(object, other, await publish(object, other, theirs))).toBe("confirmed");
    expect(await deletes(object)).toEqual([]);
    expect((await op(object, ana, "release.activate", first)).body.ok).toBe(false);
    expect(await finish(object, ana, await publish(object, ana, { ...theirs, requestId: "own" }))).toBe(
      "confirmed",
    );
    expect(await deletes(object)).toHaveLength(2);
  });

  it("keeps the app from before until a version answers at an address", async () => {
    const object = await seed();
    const input = toSite("web", ["web.example.com"]);
    await publish(object, ana, input);
    const manifest = { ...toSite("web", []).manifest, active: { kv: true } };
    const inside = await publish(object, ana, { cardId: "web", requestId: "inside", manifest });
    expect(await finish(object, ana, inside)).toBe("confirmed");
    expect(await deletes(object)).toEqual([]);
    expect(await finish(object, ana, await publish(object, ana, { ...input, requestId: "next" }))).toBe(
      "confirmed",
    );
    expect(await deletes(object)).toHaveLength(2);
  });

  it("removes the app from before when the Room of the move is gone", async () => {
    const object = await seed();
    const input = toSite("web", ["web.example.com"]);
    await publish(object, ana, input);
    for (const cardId of ["web", "api", "box"])
      await op(object, ana, "card.move", { cardId, toRoomId: "elsewhere" });
    expect((await op(object, ana, "room.delete", { roomId: "deployments" })).body.ok).toBe(true);
    expect(await finish(object, ana, await publish(object, ana, { ...input, requestId: "next" }))).toBe(
      "confirmed",
    );
    expect(await deletes(object)).toHaveLength(2);
  });

  it("does not wait for a deployer who may not finish the move", async () => {
    const object = await seed();
    const input = toSite("web", ["web.example.com"]);
    await publish(object, ana, input);
    const theirs = { ...input, requestId: "theirs", manifest: { ...input.manifest, move: false } };
    const { revision } = await publish(object, other, theirs);
    await inDb(object, (sql) => deleteWire(sql, "w-other-room"));
    await routed(object, "web");
    expect(
      await inDb(object, (sql) =>
        sql.exec("SELECT state FROM site_releases WHERE revision=?", revision as string).one(),
      ),
    ).toEqual({ state: "confirmed" });
    expect(await inDb(object, (sql) => openMoves(sql, "web" as never))).toHaveLength(1);
    // The next deploy of somebody who may not remove it says that the old app is still there.
    await inDb(object, (sql) =>
      putWire(sql, wire("w-other-card", { targetKind: "card", targetId: "web", who: "repo:acme/other" })),
    );
    const next = await publish(object, other, { ...theirs, requestId: "after" });
    await routed(object, "web");
    expect((await op(object, other, "release.activate", next)).body.data).toMatchObject({
      state: "confirmed",
      oldAppStays: true,
    });
  });

  it("asks for a new release when somebody else may open the Site before the move is finished", async () => {
    const object = await seed();
    const input = toSite("api", ["api.example.com"]);
    await publish(object, ana, input);
    const next = await publish(object, ana, { ...input, requestId: "next" });
    expect(await finish(object, ana, next)).toBe("cleanup");
    await inDb(object, (sql) => putWire(sql, wire("w-new", { who: "everyone", level: "view" })));
    expect((await op(object, ana, "release.activate", next)).body.error?.message).toContain(
      "Plan a new release",
    );
    expect((await op(object, ana, "release.inspect", { cardId: "api" })).body.data).toMatchObject([
      { state: "changed" },
    ]);
  });

  it.each([
    ["nobody stands behind the move", "jo"],
    ["somebody else started the move", "kim"],
  ])("says on the request of a page that the app from before goes for good when %s", async (_, next) => {
    const object = await seed();
    const jo = { verifier: "person", externalId: "jo@example.com" } as const;
    await inDb(object, (sql) => {
      for (const id of ["jo", "kim"]) {
        const login = { verifier: "person", externalId: `${id}@example.com` } as const;
        putMember(sql, { id, kind: "leaf", ...login, body: { name: id } });
        putWire(sql, wire(`w-${id}`, { who: id, targetId: "deployments", asks: "ana" }));
      }
    });
    const input = toSite("web", ["web.example.com"]);
    const ask = async (sent: object, by: Identity = jo) =>
      (await op(object, by, "release.deploy", sent as never)).body.askId;
    const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    await op(object, ana, "ask.answer", { askId: await ask(input), ...yes });
    await publish(object, jo, input);
    if (next === "jo")
      await inDb(
        object,
        (sql) =>
          void sql.exec(
            "UPDATE site_releases SET plan=json_set(json_remove(plan,'$.combinedId'),'$.approvalId','old')",
          ),
      );
    const { files, hostnames } = input.manifest;
    const page = {
      cardId: "web",
      requestId: "page",
      manifest: { key: "site", move: false, hostnames, files },
    };
    const view = await (
      await call(object, ana, `/api/asks/${await ask(page, { ...jo, externalId: `${next}@example.com` })}`)
    ).json();
    expect(linesOf(view as RequestView)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Retire the app from before the move: Worker script kitshn-web/),
        expect.stringMatching(/^Permanently delete KV namespace CACHE/),
        "Permanently delete any Durable Object data of the Worker",
        "Publishes 1 file.",
      ]),
    );
  });

  it("deploys without the removal where the approver may not remove the app from before", async () => {
    const object = await seed();
    const jo = { verifier: "person", externalId: "jo@example.com" } as const;
    const bo = { verifier: "person", externalId: "bo@example.com" } as const;
    const asks = (who: string) => wire("w-jo", { who: "jo", targetId: "deployments", asks: who });
    await inDb(object, (sql) => {
      putMember(sql, { id: "jo", kind: "leaf", ...jo, body: { name: "Jo" } });
      putMember(sql, { id: "bo", kind: "leaf", ...bo, body: { name: "Bo" } });
      putWire(sql, wire("w-bo", { who: "bo", targetKind: "card", targetId: "web" }));
      putWire(sql, asks("ana"));
    });
    const input = toSite("web", ["web.example.com"]);
    const deploy = async (sent: typeof input, by: Identity) => {
      const { body } = await op(object, jo, "release.deploy", sent);
      expect(body, JSON.stringify(body)).toMatchObject({ askId: expect.any(String) });
      const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      expect((await op(object, by, "ask.answer", { askId: body.askId, ...yes })).body.ok).toBe(true);
      return publish(object, jo, sent);
    };
    await deploy(input, ana);
    await inDb(object, (sql) => {
      sql.exec(
        "UPDATE site_releases SET plan=json_set(json_remove(plan,'$.combinedId'),'$.approvalId','old')",
      );
      // Bo controls the card, and not its Room.
      putWire(sql, asks("bo"));
    });
    const next = await deploy({ ...input, requestId: "next" }, bo);
    await routed(object, "web");
    expect((await op(object, jo, "release.activate", next)).body.data).toMatchObject({
      state: "confirmed",
      oldAppStays: true,
    });
    expect(await deletes(object)).toEqual([]);
  });

  it("lets the deployer of a move from before 3.0 finish it with a new deploy", async () => {
    const object = await seed();
    const jo = { verifier: "person", externalId: "jo@example.com" } as const;
    await inDb(object, (sql) => {
      putMember(sql, { id: "jo", kind: "leaf", ...jo, body: { name: "Jo" } });
      putWire(sql, wire("w-jo", { who: "jo", targetId: "deployments", asks: "ana" }));
    });
    const input = toSite("api", ["api.example.com"]);
    const deploy = async (sent: typeof input) => {
      const { askId } = (await op(object, jo, "release.deploy", sent)).body;
      const view = (await (await call(object, ana, `/api/asks/${askId}`)).json()) as RequestView;
      const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      expect((await op(object, ana, "ask.answer", { askId, ...yes })).body.ok).toBe(true);
      return [linesOf(view), await finish(object, jo, await publish(object, jo, sent))];
    };
    expect(await deploy(input)).toEqual([expect.any(Array), "cleanup"]);
    // Its plan names the approval in the way from before.
    await inDb(
      object,
      (sql) =>
        void sql.exec(
          "UPDATE site_releases SET plan=json_set(json_remove(plan,'$.combinedId'),'$.approvalId','old')",
        ),
    );
    await runInDurableObject(stub(object), (kitshn) => kitshn.online.add("box"));
    const [says, state] = await deploy({ ...input, requestId: "next" });
    // Whoever says yes reads that the old app goes, where it is and what stays, also with the same files again.
    expect(says).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Retire the app from before the move on .*box.*: Compose project/i),
        "Keep the volumes.",
        "The app keeps the same files and settings.",
      ]),
    );
    expect(String(says)).not.toContain("Changes nothing");
    expect(state).toBe("confirmed");
    expect(await inDb(object, (sql) => openMoves(sql, "api" as never))).toHaveLength(0);
    // The next one has nothing to remove any more.
    const [later] = await deploy({ ...input, requestId: "later" });
    expect(String(later)).not.toContain("from before the move");
  });

  it("finishes an approved move when its machine comes back after more than a week", async () => {
    const object = await seed();
    const jo = { verifier: "person", externalId: "jo@example.com" } as const;
    await inDb(object, (sql) => {
      putMember(sql, { id: "jo", kind: "leaf", ...jo, body: { name: "Jo" } });
      putWire(sql, wire("w-jo", { who: "jo", targetId: "deployments", asks: "ana" }));
    });
    const input = toSite("api", ["api.example.com"]);
    const { askId } = (await op(object, jo, "release.deploy", input)).body;
    const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect((await op(object, ana, "ask.answer", { askId, ...yes })).body.ok).toBe(true);
    const ref = await publish(object, jo, input);
    expect(await finish(object, jo, ref)).toBe("cleanup");
    expect(await inDb(object, (sql) => keptRequests(sql))).toContain(askId);
    // Without its approval, such as in a kitshn that deleted it already, the move stays open.
    await runInDurableObject(stub(object), (kitshn) => kitshn.online.add("box"));
    expect(await finish(object, jo, ref)).toBe("confirmed");
    expect(await removals(object)).toBe(2);
    expect(await inDb(object, (sql) => keptRequests(sql))).not.toContain(askId);
  });

  it("keeps the approval of a move no longer once its machine left kitshn for good", async () => {
    const object = await seed();
    const jo = { verifier: "person", externalId: "jo@example.com" } as const;
    await inDb(object, (sql) => {
      putMember(sql, { id: "jo", kind: "leaf", ...jo, body: { name: "Jo" } });
      putWire(sql, wire("w-jo", { who: "jo", targetId: "deployments", asks: "ana" }));
    });
    const input = toSite("api", ["api.example.com"]);
    const { askId } = (await op(object, jo, "release.deploy", input)).body;
    const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect((await op(object, ana, "ask.answer", { askId, ...yes })).body.ok).toBe(true);
    const ref = await publish(object, jo, input);
    expect(await finish(object, jo, ref)).toBe("cleanup");
    expect(await inDb(object, (sql) => keptRequests(sql))).toContain(askId);
    const gone = await op(object, ana, "card.delete", { cardId: "box" });
    expect(gone.body, JSON.stringify(gone.body)).toMatchObject({ ok: true });
    expect(await inDb(object, (sql) => keptRequests(sql))).not.toContain(askId);
    // The machine took the app along, so nothing is left to do.
    expect(await finish(object, jo, ref)).toBe("confirmed");
  });

  it("never calls a move finished while the app from before is there", async () => {
    const object = await seed();
    const jo = { verifier: "person", externalId: "jo@example.com" } as const;
    await inDb(object, (sql) => {
      putMember(sql, { id: "jo", kind: "leaf", ...jo, body: { name: "Jo" } });
      putWire(sql, wire("w-jo", { who: "jo", targetId: "deployments", asks: "ana" }));
    });
    const input = toSite("api", ["api.example.com"]);
    const { askId } = (await op(object, jo, "release.deploy", input)).body;
    const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect((await op(object, ana, "ask.answer", { askId, ...yes })).body.ok).toBe(true);
    const ref = await publish(object, jo, input);
    expect(await finish(object, jo, ref)).toBe("cleanup");
    await inDb(object, (sql) => void sql.exec("DELETE FROM request_parents WHERE id=?", askId!));
    await runInDurableObject(stub(object), (kitshn) => kitshn.online.add("box"));
    expect(await finish(object, jo, ref)).toBe("cleanup");
    expect((await op(object, ana, "card.delete", { cardId: "api" })).body.ok).toBe(false);
    expect(await finish(object, ana, await publish(object, ana, { ...input, requestId: "next" }))).toBe(
      "confirmed",
    );
    expect((await op(object, ana, "card.delete", { cardId: "api" })).body.ok).toBe(true);
  });

  it("lets its deployer finish it alone after the approver of the move lost their share", async () => {
    const object = await seed();
    const jo = { verifier: "person", externalId: "jo@example.com" } as const;
    await inDb(object, (sql) => {
      putMember(sql, { id: "jo", kind: "leaf", ...jo, body: { name: "Jo" } });
      putWire(sql, wire("w-jo", { who: "jo", targetId: "deployments", asks: "ana" }));
    });
    const input = toSite("web", ["web.example.com"]);
    const { askId } = (await op(object, jo, "release.deploy", input)).body;
    const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect((await op(object, ana, "ask.answer", { askId, ...yes })).body.ok).toBe(true);
    await publish(object, jo, input);
    await inDb(object, (sql) => {
      putWire(sql, wire("w-jo", { who: "jo" }));
      deleteWire(sql, "w-owner");
    });
    expect(await finish(object, jo, await publish(object, jo, { ...input, requestId: "next" }))).toBe(
      "confirmed",
    );
    expect(await deletes(object)).toHaveLength(2);
  });

  it.each(["before its deploy", "after its start", "while it waits for its address"])(
    "a Pause %s: an approved move asks anew, or goes on to its end",
    async (when) => {
      const object = await seed();
      const jo = { verifier: "person", externalId: "jo@example.com" } as const;
      await inDb(object, (sql) => {
        putMember(sql, { id: "jo", kind: "leaf", ...jo, body: { name: "Jo" } });
        putWire(sql, wire("w-jo", { who: "jo", targetId: "deployments", asks: "ana" }));
      });
      const pauses = async (now: string) => {
        if (now !== when) return;
        for (const paused of [true, false])
          expect((await op(object, ana, "pause.set", { paused })).body.ok).toBe(true);
      };
      const input = toSite("web", ["web.example.com"]);
      const deploy = async () => (await op(object, jo, "release.deploy", input)).body;
      const { askId } = await deploy();
      const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
      expect((await op(object, ana, "ask.answer", { askId, ...yes })).body.ok).toBe(true);
      await pauses("before its deploy");
      const started = await deploy();
      if (when === "before its deploy") {
        expect(started).toMatchObject({ ok: false, askId: expect.any(String) });
        expect(started.askId).not.toBe(askId);
        return;
      }
      const release = { cardId: "web", revision: started.data!["revision"], manifest: input.manifest };
      await pauses("after its start");
      await upload(object, jo, "web", release.revision);
      expect((await op(object, jo, "release.activate", release)).body.ok).toBe(true);
      await pauses("while it waits for its address");
      expect(await finish(object, jo, release)).toBe("confirmed");
      expect(await deletes(object)).toHaveLength(2);
    },
  );

  it("deploys after the person who approved the move left, and removes the app when somebody may", async () => {
    const object = await seed();
    const jo = { verifier: "person", externalId: "jo@example.com" } as const;
    const share = { targetId: "deployments", who: "repo:acme/shop" } as const;
    await inDb(object, (sql) => {
      putMember(sql, { id: "jo", kind: "leaf", ...jo, body: { name: "Jo" } });
      putWire(sql, wire("w-jo", { who: "jo" }));
      putMember(sql, { id: "admins", kind: "set", body: { name: "Admins" } });
      for (const id of ["ana", "jo"]) addMemberEdge(sql, "admins", id);
      putWire(sql, wire("w-shop-room", { ...share, asks: "admins" }));
    });
    const input = toSite("web", ["web.example.com"]);
    const { askId } = (await op(object, shop, "release.deploy", input)).body;
    const yes = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect((await op(object, jo, "ask.answer", { askId, ...yes })).body.ok).toBe(true);
    await publish(object, shop, input);
    expect((await op(object, ana, "member.delete", { memberId: "jo" })).body.ok).toBe(true);
    const next = await publish(object, shop, { ...input, requestId: "next" });
    expect(await finish(object, shop, next)).toBe("confirmed");
    expect(await deletes(object)).toEqual([]);
    await inDb(object, (sql) => putWire(sql, wire("w-shop-room", share)));
    expect(await finish(object, shop, await publish(object, shop, { ...input, requestId: "third" }))).toBe(
      "confirmed",
    );
    expect(await deletes(object)).toHaveLength(2);
  });

  it("removes the app from before with the same files again, once its deployer may", async () => {
    const object = await seed();
    const jo = { verifier: "person", externalId: "jo@example.com" } as const;
    const may = (...ops: string[]) =>
      inDb(object, (sql) => putWire(sql, wire("w-jo", { who: "jo", ops: ["release.deploy", ...ops] })));
    await inDb(object, (sql) => putMember(sql, { id: "jo", kind: "leaf", ...jo, body: { name: "Jo" } }));
    await may();
    const input = toSite("web", ["web.example.com"]);
    await publish(object, ana, input);
    const local = { cardId: "web", manifest: { ...input.manifest, move: false } } as typeof input;
    const first = await publish(object, jo, local);
    expect(await finish(object, jo, first)).toBe("confirmed");
    expect((await op(object, jo, "release.deploy", local)).body.data?.["revision"]).toBe(first.revision);
    await may("cf-app.teardown");
    expect(await finish(object, jo, await publish(object, jo, local))).toBe("confirmed");
    expect(await deletes(object)).toHaveLength(2);
  });

  it("removes the app from before once, also when a share changes at that moment", async () => {
    const object = await seed();
    const input = toSite("api", ["api.example.com"]);
    await publish(object, ana, input);
    const next = await publish(object, ana, { ...input, requestId: "next" });
    await runInDurableObject(stub(object), (kitshn, state) => {
      kitshn.online.add("box");
      kitshn.duringMachineCall = () => {
        kitshn.duringMachineCall = null;
        putWire(state.storage.sql, wire("w-new", { who: "everyone", level: "view" }));
      };
    });
    await finish(object, ana, next);
    expect(await finish(object, ana, await publish(object, ana, { ...input, requestId: "third" }))).toBe(
      "confirmed",
    );
    expect(await removals(object)).toBe(1);
  });

  it("removes each of two apps from before once", async () => {
    const object = await seed();
    const input = toSite("api", ["api.example.com"]);
    const alarmsByHand = (on: boolean) =>
      runInDurableObject(stub(object), (kitshn) => {
        kitshn.alarmsByHand = on;
      });
    // An alarm in between would finish the first move, while its machine is still there or while it is gone.
    await alarmsByHand(true);
    await publish(object, ana, input);
    const gone = await op(object, ana, "card.delete", { cardId: "box" });
    const config = {
      driver: "cf-worker",
      script: "kitshn-api",
      status: "online",
      hostnames: input.manifest.hostnames,
    };
    await op(object, ana, "card.remove_capability", { cardId: "api", capability: "workload" });
    await op(object, ana, "card.set_capability", { cardId: "api", capability: "workload", config });
    await op(object, ana, "change.undo", { changeId: gone.body.data!["changeId"] });
    const next = await publish(object, ana, { ...input, requestId: "next" });
    expect(await inDb(object, (sql) => openMoves(sql, "api" as never))).toHaveLength(2);
    await alarmsByHand(false);
    await runInDurableObject(stub(object), (kitshn) => {
      kitshn.online.add("box");
      kitshn.account.fail = "/deployments";
    });
    // One that came while they were held is gone, and no other follows by itself.
    await runInDurableObject(stub(object), (kitshn) => kitshn.alarm());
    expect(await finish(object, ana, next)).toBe("cleanup");
    await runInDurableObject(stub(object), (kitshn) => {
      kitshn.online.delete("box");
      kitshn.account.fail = null;
    });
    expect(await finish(object, ana, next)).toBe("confirmed");
    expect(await removals(object)).toBe(1);
  });

  it("publishes one file as a page while the app from before is still there", async () => {
    const object = await seed();
    await publish(object, ana, toSite("web", ["web.example.com"]));
    const manifest = {
      key: "site",
      move: false,
      files: [{ ...toSite("web", []).manifest.files[0]!, path: "report.html" }],
    };
    const { data } = (await op(object, ana, "release.deploy", { cardId: "web", requestId: "page", manifest }))
      .body;
    const ref = { cardId: "web", revision: data!["revision"] };
    await upload(object, ana, "web", ref.revision, "hello", "report.html");
    await op(object, ana, "release.activate", { ...ref, manifest });
    await routed(object, "web");
    const { body } = await op(object, ana, "release.activate", ref);
    expect(body.data).toMatchObject({ state: "confirmed", page: { version: 2 } });
    expect(await deletes(object)).toHaveLength(2);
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

  it("only recommends proof while the staged audience and approval requirements still match", async () => {
    const object = await seed();
    const { cardId, manifest } = toSite("web", ["web.example.com"]);
    await inDb(object, (sql) => putWire(sql, wire("w-owner", { needsPasskey: true })));
    const staged = await call(object, { ...ana, passkeyApp: true }, "/op/passkey/release.deploy", {
      method: "POST",
      body: JSON.stringify({ cardId, manifest }),
    });
    const { data } = await staged.json<{ data: { revision: string } }>();
    const input = { cardId, revision: data.revision };
    const readiness = async () =>
      (
        await op(object, ana, "state.readiness", {
          _passive: true,
          call: { op: "release.activate", input },
        })
      ).body.data;
    expect(await readiness()).toMatchObject({ reason: "caller-proof" });
    expect((await op(object, ana, "release.activate", { ...input, manifest })).body.error?.code).toBe(
      "passkey",
    );
    // Nobody approved this release, so it does not depend on who can open the app (#786).
    await inDb(object, (sql) => putWire(sql, wire("reader", { who: "repo:acme/other", level: "view" })));
    expect(await readiness()).toMatchObject({ reason: "caller-proof" });
    await inDb(object, (sql) =>
      putWire(sql, wire("w-owner", { needsPasskey: true, asks: "repo:acme/other" })),
    );
    expect(await readiness()).toMatchObject({ reason: "changed" });
    expect(await deletes(object)).toEqual([]);
  });

  it("replans an unchanged local artifact after the app moved to another Room", async () => {
    const object = await seed();
    const { cardId, manifest } = toSite("web", ["web.example.com"]);
    const plan = () => op(object, ana, "release.deploy", { cardId, manifest });
    const first = (await plan()).body.data!;
    const ref = { cardId, revision: first["revision"] };
    expect((await upload(object, ana, cardId, ref.revision)).ok).toBe(true);
    expect((await op(object, ana, "card.move", { cardId, toRoomId: "private" })).body.ok).toBe(true);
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

describe("the same deploy after its predecessor changed outside of the graph (release.deploy)", () => {
  it("starts again for a Worker that somebody deployed meanwhile, with an approval of its own", async () => {
    const object = await seed();
    const { cardId, manifest } = toSite("web", ["web.example.com"]);
    const again = async () => (await op(object, shop, "release.deploy", { cardId, manifest })).body;
    const { askId } = await again();
    const yes = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect((await op(object, ana, "ask.answer", yes)).body.ok).toBe(true);
    const revision = (await again()).data?.["revision"];
    expect((await again()).data?.["revision"]).toBe(revision);
    await runInDurableObject(stub(object), (machine) => {
      const { account } = machine;
      const original = account.call;
      Object.assign(account, {
        call: (...args: Parameters<typeof original>) =>
          args[0] === "GET" && args[1].endsWith("/deployments")
            ? Promise.resolve({ deployments: [{ id: "deployment-two" }] })
            : original(...args),
      });
    });
    const next = await again();
    expect(next).toMatchObject({ ok: false, askId: expect.any(String) });
    expect(next.askId).not.toBe(askId);
  });

  it("starts again after a rollback on the machine, for a caller who needs no approval", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (machine, { storage: { sql } }) => {
      machine.online.add("box");
      machine.tunnels.set("box", "tunnel-1");
      machine.siteRevision = "20260101000000000-previous";
      const workload = { driver: "site", hostnames: ["docs.example.com"] };
      putCard(sql, card("docs", { roomId: "deployments", placeId: "box", capabilities: { workload } }));
    });
    const { cardId, manifest } = toSite("docs", ["docs.example.com"]);
    const again = async () =>
      (await op(object, ana, "release.deploy", { cardId, manifest })).body.data?.["revision"];
    const revision = await again();
    expect(await again()).toBe(revision);
    await runInDurableObject(stub(object), (machine) => {
      machine.siteRevision = "20260101000000000-rolledback";
    });
    const next = await again();
    expect(next).toEqual(expect.any(String));
    expect(next).not.toBe(revision);
    expect(await again()).toBe(next);
  });
});

describe("the same deploy again after a break (release.deploy)", () => {
  const bob: Identity = { verifier: "person", externalId: "bob@example.com" };
  const HELLO = toSite("", []).manifest.files[0]!;
  const files = [{ ...HELLO, path: "about.html" }, HELLO];
  const manifest = { key: "docs", move: false, hostnames: ["docs.example.com"], files };
  /** The edge Site `docs`. bob and the repo acme/shop control it only once ana approves. */
  async function seedDocs() {
    const object = await seed();
    await inDb(object, (sql) => {
      putMember(sql, {
        id: "bob",
        kind: "leaf",
        verifier: "person",
        externalId: bob.externalId,
        body: { name: "bob" },
      });
      putCard(
        sql,
        card("docs", {
          roomId: "deployments",
          placeId: PLACE_EDGE_ID,
          capabilities: {
            workload: { driver: "site", appKey: "docs", repoId: "777", hostnames: ["docs.example.com"] },
          },
        }),
      );
      for (const who of ["bob", "repo:acme/shop"])
        putWire(sql, wire(`docs-${who}`, { targetKind: "card", targetId: "docs", who, asks: "ana" }));
    });
    return object;
  }
  const asks = (object: string) =>
    inDb(object, (sql) => sql.exec<{ id: string }>("SELECT id FROM request_parents").toArray().length);
  const releases = (object: string) =>
    inDb(
      object,
      (sql) => sql.exec("SELECT revision FROM site_releases WHERE card_id='docs'").toArray().length,
    );
  const approve = async (object: string, askId: string | undefined) =>
    expect(
      (
        await op(object, ana, "ask.answer", {
          askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        })
      ).body,
    ).toMatchObject({ ok: true });

  const BREAKS = ["planned", "uploading", "uploaded", "activated", "confirmed"] as const;
  type Break = (typeof BREAKS)[number];
  /** The calls of `kitshn deploy` for a Site, in its order. It stops after `end`, as a lost connection does. */
  async function deploy(object: string, who: Identity, end: Break = "confirmed") {
    const requestId = who === shop ? "github-9001" : undefined;
    if (requestId) {
      const found = await op(object, who, "deploy.ensure_card", {
        key: "docs",
        driver: "site",
        hostnames: manifest.hostnames,
        cardId: "docs",
      });
      if (!found.body.ok) return found.body;
    }
    const planned = await op(object, who, "release.deploy", { cardId: "docs", requestId, manifest });
    if (!planned.body.ok || end === "planned") return planned.body;
    const ref = { cardId: "docs", revision: planned.body.data!["revision"] };
    let state = planned.body.data!["state"];
    if (state === "staging")
      for (const { path } of end === "uploading" ? files.slice(0, 1) : files)
        // Reading the answer to its end lets the object be evicted.
        expect(await (await upload(object, who, "docs", ref.revision, "hello", path)).json()).toMatchObject({
          ok: true,
        });
    if (end === "uploading" || end === "uploaded") return planned.body;
    let last = planned.body;
    for (let tries = 0; tries < 100 && state !== "confirmed"; tries++) {
      last = (
        await op(object, who, "release.activate", { ...ref, ...(state === "staging" ? { manifest } : {}) })
      ).body;
      expect(last).toMatchObject({ ok: true });
      state = last.data!["state"];
      if (end === "activated") return last;
      if (state !== "confirmed") await routed(object, "docs");
    }
    return last;
  }

  for (const [name, who] of [
    ["a person", bob],
    ["a GitHub workflow run", shop],
  ] as const)
    it.each(BREAKS)(
      `finishes the release of ${name} that broke when it was %s, with one approval`,
      async (end) => {
        const object = await seedDocs();
        const asked = await deploy(object, who);
        expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
        await approve(object, asked.askId);
        const broken = await deploy(object, who, end);
        expect(broken.data).toMatchObject({
          state: end === "confirmed" ? "confirmed" : end === "activated" ? "routing" : "staging",
        });
        await evictDurableObject(stub(object));
        const again = await deploy(object, who);
        expect(again).toMatchObject({
          ok: true,
          data: {
            state: "confirmed",
            revision: broken.data!["revision"],
            hostnames: ["docs.example.com"],
          },
        });
        // Once more, now that it is live: the same answer, with no new release and no question to the approver.
        expect((await deploy(object, who)).data).toMatchObject({ revision: broken.data!["revision"] });
        expect([await asks(object), await releases(object)]).toEqual([1, 1]);
      },
    );

  it.each([
    ["access", "confirmed"],
    ["address", "confirmed"],
    ["version", "confirmed"],
  ] as const)(
    "makes a new release with its own approval after somebody changed the %s of a release that was %s",
    async (what, end) => {
      const object = await seedDocs();
      await approve(object, (await deploy(object, bob)).askId);
      const live = (await deploy(object, bob, end)).data!["revision"];
      if (what === "access")
        await inDb(object, (sql) =>
          putWire(
            sql,
            wire("reader", { targetKind: "card", targetId: "docs", who: "everyone", level: "view" }),
          ),
        );
      else {
        const other = {
          cardId: "docs",
          requestId: "other",
          manifest: {
            ...manifest,
            files: [HELLO],
            ...(what === "address" ? { hostnames: ["docs.example.com", "help.example.com"] } : {}),
          },
        };
        await publish(object, ana, other);
      }
      const before = await releases(object);
      const next = await deploy(object, bob);
      expect(next).toMatchObject({ ok: false, askId: expect.any(String) });
      await approve(object, next.askId);
      const fresh = await deploy(object, bob);
      expect(fresh.data).toMatchObject({ state: "confirmed" });
      expect(fresh.data!["revision"]).not.toBe(live);
      expect(await releases(object)).toBe(before + 1);
    },
  );

  it("goes on after a share while the address of the live version is not confirmed yet", async () => {
    const object = await seedDocs();
    await approve(object, (await deploy(object, bob)).askId);
    const { data } = await deploy(object, bob, "activated");
    const revision = data!["revision"];
    expect(data).toMatchObject({ state: "routing" });
    await inDb(object, (sql) =>
      putWire(sql, wire("reader", { targetKind: "card", targetId: "docs", who: "everyone", level: "view" })),
    );
    // Whether the alarm confirmed it by now or not.
    expect((await op(object, bob, "release.activate", { cardId: "docs", revision })).body).toMatchObject({
      ok: true,
    });
    expect((await deploy(object, bob)).data).toMatchObject({ revision, state: "confirmed" });
    expect([await asks(object), await releases(object)]).toEqual([1, 1]);
  });

  it("finishes the clean-up of a move when the same workflow run runs again, with one approval", async () => {
    const object = await seed();
    const input = toSite("api", ["api.example.com"]);
    const again = async () => {
      const found = await op(object, shop, "deploy.ensure_card", discover("api", ["api.example.com"]));
      expect(found.body).toMatchObject({ ok: true });
      return (await op(object, shop, "release.deploy", input)).body;
    };
    const asked = await again();
    const answered = await op(object, ana, "ask.answer", {
      askId: asked.askId,
      answer: "approve",
      duration: "once",
    });
    expect(answered.body).toMatchObject({ ok: true });
    const ref = await publish(object, shop, input);
    await routed(object, "api");
    // The machine is offline, so the old app stays for now.
    expect((await op(object, shop, "release.activate", ref)).body.data?.["state"]).toBe("cleanup");
    expect((await again()).data).toMatchObject({ revision: ref.revision, state: "cleanup" });
    await runInDurableObject(stub(object), (kitshn) => kitshn.online.add("box"));
    expect((await op(object, shop, "release.activate", ref)).body.data?.["state"]).toBe("confirmed");
    expect((await again()).data).toMatchObject({ revision: ref.revision, state: "confirmed" });
    expect(await asks(object)).toBe(1);
  });

  it("refuses to run an old workflow run again over a newer version", async () => {
    const object = await seedDocs();
    await approve(object, (await deploy(object, shop)).askId);
    await deploy(object, shop);
    const newer = await publish(object, ana, {
      cardId: "docs",
      requestId: "newer",
      manifest: { ...manifest, files: [HELLO] },
    });
    expect((await deploy(object, shop)).error?.message).toContain("Start a new workflow run");
    expect(await inDb(object, (sql) => activeSiteRevision(sql, "docs"))).toBe(newer.revision);
  });
});

function staticInput(hostname: string | null = null) {
  const requestId = crypto.randomUUID();
  const name = "Lunch picker";
  const files = toSite("unused", []).manifest.files;
  return {
    name,
    roomId: "deployments",
    placeId: null,
    capabilities: { workload: { driver: "site", hostname: null, name } },
    siteDrop: { requestId, source: "folder", hostname, files },
  };
}
describe("a live version whose deployer never comes back", () => {
  const active = { kv: true };
  /** ana puts a Site with visitor data at Cloudflare. Its first version is confirmed, if `first` says so. */
  async function site({ first = false } = {}) {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("notes", {
          roomId: "deployments",
          placeId: PLACE_EDGE_ID,
          capabilities: { workload: { driver: "site", appKey: "notes", hostnames: ["notes.example.com"] } },
        }),
      ),
    );
    const input = (requestId: string, hostnames = ["notes.example.com"]) => {
      const { manifest } = toSite("", hostnames);
      return { cardId: "notes", requestId, manifest: { ...manifest, key: "notes", move: false, active } };
    };
    if (first) {
      await publish(object, ana, input("first"));
      await until(async () => (await live(object)).state === "confirmed");
    }
    return { object, input };
  }
  const live = (object: string, cardId = "notes") =>
    inDb(object, (sql) =>
      sql
        .exec<{ revision: string; state: string; data_ready: number }>(
          "SELECT revision,state,data_ready FROM site_releases WHERE card_id=? AND current=1",
          cardId,
        )
        .one(),
    );
  const alarmAt = (object: string, set?: number) =>
    runInDurableObject(stub(object), async (_, state) => {
      if (set) await state.storage.setAlarm(set);
      return state.storage.getAlarm();
    });
  type Kitshn = Record<string, (...args: unknown[]) => Promise<unknown>>;
  /** Setting up the data fails until `works`, as when the object stops right after the switch. */
  const breakData = async (object: string) => {
    const kitshn = (await instance(object)) as unknown as Kitshn;
    const applied: [string, SiteSettings][] = [];
    /** The alarm that is set right after the switch. */
    const alarms: (number | null)[] = [];
    let broken = true;
    kitshn["syncSiteSettings"] = async (...args) => {
      if (broken) {
        alarms.push(await alarmAt(object));
        throw new Error("The object stopped.");
      }
      applied.push(args as [string, SiteSettings]);
      return true;
    };
    return { applied, alarms, works: () => (broken = false), breaks: () => (broken = true) };
  };
  /** The deploy up to the switch. Its last call fails, and nobody calls again. */
  async function cutOff(
    object: string,
    input: ReturnType<Awaited<ReturnType<typeof site>>["input"]>,
    beforeSwitch = async () => {},
  ) {
    const { data } = (await op(object, ana, "release.deploy", input)).body;
    const ref = { cardId: input.cardId, revision: data!["revision"] as string };
    // Reading each answer to its end lets the object be evicted.
    expect(await (await upload(object, ana, ref.cardId, ref.revision)).json()).toMatchObject({ ok: true });
    await beforeSwitch();
    const answer = await call(object, ana, "/op/release.activate", {
      method: "POST",
      body: JSON.stringify({ ...ref, manifest: input.manifest }),
    });
    expect([answer.status, (await answer.text()).length > 0]).toEqual([500, true]);
    return ref;
  }
  const alarm = async (object: string) => {
    const kitshn = await instance(object);
    await runInDurableObject(stub(object), (each) => each.ring());
    await kitshn.backgroundDone();
  };
  /** From now on only the test runs the alarm. */
  const byHand = async (object: string) => {
    const kitshn = await instance(object);
    kitshn.alarmsByHand = true;
    await kitshn.backgroundDone();
  };

  it("is confirmed by the alarm, also with visitor data", async () => {
    const { object, input } = await site();
    const { revision } = await publish(object, ana, input("only"));
    await until(async () => (await live(object)).state === "confirmed");
    expect(await live(object)).toMatchObject({ revision, data_ready: 1 });
  });

  it("gets its data from the alarm when the client stopped right after the switch", async () => {
    const { object, input } = await site();
    const data = await breakData(object);
    const { revision } = await cutOff(object, input("only"));
    expect(await live(object)).toEqual({ revision, state: "routing", data_ready: 0 });
    data.works();
    await alarm(object);
    await until(async () => (await live(object)).state === "confirmed");
    expect(await live(object)).toMatchObject({ revision, data_ready: 1 });
    expect(data.applied).toEqual([["notes", { at: expect.any(Number), indexes: [], crons: [] }]]);
  });

  it("has an alarm before the switch, so a stop of the object loses nothing", async () => {
    const { object, input } = await site();
    const { alarms } = await breakData(object);
    const { revision } = await cutOff(object, input("only"), async () => {
      await (await instance(object)).backgroundDone();
      await alarmAt(object, Date.now() + 3_600_000);
    });
    expect(alarms).toEqual([expect.any(Number)]);
    expect(alarms[0]).toBeLessThanOrEqual(Date.now() + 30_000);
    await evictDurableObject(stub(object));
    await alarm(object);
    await until(async () => (await live(object)).state === "confirmed");
    expect(await live(object)).toMatchObject({ revision });
  });

  it("is finished also beside one whose plan nobody can read", async () => {
    const { object, input } = await site();
    await publish(object, ana, toSite("web", ["web.example.com"]));
    await inDb(object, (sql) => sql.exec("UPDATE site_releases SET plan='{' WHERE card_id='web'"));
    await publish(object, ana, input("only"));
    await until(async () => (await live(object)).state === "confirmed");
    expect((await call(object, ana, "/api/state")).status).toBe(200);
  });

  it("is finished at once by a new kitshn, whenever the next alarm was planned", async () => {
    const { object, input } = await site();
    await breakData(object);
    await cutOff(object, input("only"));
    await (await instance(object)).backgroundDone();
    const late = Date.now() + 3_600_000;
    await runInDurableObject(stub(object), async (_, state) => {
      await state.storage.setAlarm(late);
      state.storage.sql.exec("UPDATE meta SET value=? WHERE key='alarm_settings'", `old:${late}`);
    });
    await evictDurableObject(stub(object));
    await until(async () => (await live(object)).state === "confirmed");
  });

  /** What the card says, once the version is live for five minutes. */
  const says = async (object: string, cardId = "notes") => {
    await inDb(object, (sql) =>
      sql.exec(
        "UPDATE site_releases SET plan=json_set(plan,'$.liveAt',?) WHERE card_id=? AND current=1",
        Date.now() - 5 * 60_000,
        cardId,
      ),
    );
    const state = (await (await call(object, ana, "/api/state")).json()) as {
      waits: { address?: Record<string, { text: string }> };
    };
    return state.waits.address?.[cardId]?.text;
  };

  const share = (sql: SqlStorage) =>
    putWire(sql, wire("reader", { targetKind: "card", targetId: "notes", who: "everyone", level: "view" }));
  const otherRoom = (sql: SqlStorage) => putCard(sql, { ...getCard(sql, "notes")!, roomId: "elsewhere" });

  it.each([["notes.example.com"], []])(
    "gets its data and is finished although somebody shared it (%j)",
    async (...hostnames) => {
      const { object, input } = await site();
      const data = await breakData(object);
      const { revision } = await cutOff(object, input("only", hostnames));
      expect(await says(object)).toBe(
        "Its new version is live. kitshn could not set up its data yet. It tries again by itself.",
      );
      await inDb(object, share);
      data.works();
      await alarm(object);
      await until(async () => (await live(object)).state === "confirmed");
      expect(await live(object)).toMatchObject({ revision, data_ready: 1 });
      expect(data.applied).toHaveLength(1);
      expect(await says(object)).toBeUndefined();
    },
  );

  it("stays unconfirmed in another Room, before and after its data is set up", async () => {
    const { object, input } = await site();
    const data = await breakData(object);
    await cutOff(object, input("only"));
    await inDb(object, otherRoom);
    data.works();
    await alarm(object);
    await alarm(object);
    expect(await live(object)).toMatchObject({ state: "routing", data_ready: 0 });
    await inDb(object, (sql) => sql.exec("UPDATE site_releases SET data_ready=1"));
    await alarm(object);
    await alarm(object);
    expect(await live(object)).toMatchObject({ state: "routing" });
    expect(await says(object)).toBe(
      "Its new version is live. Its settings or its Room changed before kitshn confirmed its address. Deploy it again.",
    );
  });

  it("stays unconfirmed when somebody changed its settings since the switch, and its card says so", async () => {
    const { object, input } = await site();
    const data = await breakData(object);
    const { revision } = await cutOff(object, input("only"));
    await inDb(object, (sql) => {
      const notes = getCard(sql, "notes")!;
      const config = { kv: true, submit: { enabled: true } };
      const version = notes.capabilities.data!.version + 1;
      putCard(sql, {
        ...notes,
        capabilities: { ...notes.capabilities, data: { ...notes.capabilities.data!, config, version } },
      });
    });
    data.works();
    await alarm(object);
    await alarm(object);
    expect(await live(object)).toEqual({ revision, state: "routing", data_ready: 0 });
    expect(data.applied).toEqual([]);
    expect(await says(object)).toMatch(/Its settings or its Room changed before .* Deploy it again\./);
    // Its deployer hears the same.
    expect((await op(object, ana, "release.inspect", { cardId: "notes" })).body.data).toMatchObject([
      { state: "changed" },
    ]);
    // That way out works.
    await publish(object, ana, input("again"));
    await until(async () => (await live(object)).state === "confirmed");
    expect(await says(object)).toBeUndefined();
  });

  /** A version whose data is set up, while Cloudflare refuses its address. `heal` ends that. */
  async function refusedAtCloudflare() {
    const { object, input } = await site();
    const { cf } = await instance(object);
    cf.fail((each) => each.op === "put", 500);
    // An address of its own. An alarm that came before can have made the one of the Card already.
    const { revision } = await publish(object, ana, input("only", ["new.example.com"]));
    await alarm(object);
    expect(await live(object)).toEqual({ revision, state: "routing", data_ready: 1 });
    const heal = async () => {
      cf.heal();
      await inDb(object, (sql) => sql.exec("UPDATE cf_objects SET retry_at=NULL"));
      await alarm(object);
      await alarm(object);
    };
    return { object, heal };
  }
  it("says that Cloudflare refuses, and is confirmed once it does not", async () => {
    const { object, heal } = await refusedAtCloudflare();
    expect(await says(object)).toContain("Cloudflare does not take all of its address yet");
    await heal();
    expect(await live(object)).toMatchObject({ state: "confirmed" });
  });
  it("is confirmed once Cloudflare has its address, although somebody shared it", async () => {
    const { object, heal } = await refusedAtCloudflare();
    await inDb(object, share);
    await alarm(object);
    expect(await live(object)).toMatchObject({ state: "routing", data_ready: 1 });
    await heal();
    expect(await live(object)).toMatchObject({ state: "confirmed" });
  });

  it("is confirmed with the new people, and not before Cloudflare lets them in", async () => {
    // Its address works already, for ana alone. Only the share is new to Cloudflare.
    const { object, input } = await site({ first: true });
    const data = await breakData(object);
    const { revision } = await cutOff(object, input("second"));
    const { cf } = await instance(object);
    cf.fail((each) => each.op === "put", 500);
    await inDb(object, share);
    data.works();
    for (let times = 0; times < 3; times++) await alarm(object);
    expect(await live(object)).toEqual({ revision, state: "routing", data_ready: 1 });
    expect(await says(object)).toContain("Cloudflare does not take all of its address yet");
    const open = () =>
      inDb(object, (sql) =>
        sql
          .exec<{ bypass: number }>(
            "SELECT json_extract(activated,'$.access.bypass') AS bypass FROM site_releases WHERE card_id='notes' AND current=1",
          )
          .one(),
      );
    expect(await open()).toEqual({ bypass: 0 });
    cf.heal();
    await inDb(object, (sql) => sql.exec("UPDATE cf_objects SET retry_at=NULL"));
    await alarm(object);
    await until(async () => (await live(object)).state === "confirmed");
    expect(await open()).toEqual({ bypass: 1 });
  });

  it("stays unconfirmed during a Pause, also without an address", async () => {
    const { object, input } = await site();
    await breakData(object);
    await cutOff(object, input("only", []));
    expect((await op(object, ana, "pause.set", { paused: true })).body.ok).toBe(true);
    await inDb(object, (sql) => sql.exec("UPDATE site_releases SET data_ready=1"));
    await alarm(object);
    expect(await live(object)).toMatchObject({ state: "routing" });
    expect((await op(object, ana, "pause.set", { paused: false })).body.ok).toBe(true);
    await alarm(object);
    await until(async () => (await live(object)).state === "confirmed");
  });

  it("waits for the end of a Pause", async () => {
    const { object, input } = await site();
    const data = await breakData(object);
    await cutOff(object, input("only"));
    expect((await op(object, ana, "pause.set", { paused: true })).body.ok).toBe(true);
    data.works();
    await alarm(object);
    await alarm(object);
    expect(await live(object)).toMatchObject({ state: "routing", data_ready: 0 });
    expect((await op(object, ana, "pause.set", { paused: false })).body.ok).toBe(true);
    await alarm(object);
    await until(async () => (await live(object)).state === "confirmed");
  });

  it("never touches a version that another one replaced meanwhile", async () => {
    const { object, input } = await site();
    const data = await breakData(object);
    const first = await cutOff(object, input("first"));
    const kitshn = (await instance(object)) as unknown as Kitshn;
    const slow = Promise.withResolvers<void>();
    kitshn["syncSiteSettings"] = async (...args) => {
      data.applied.push(args as [string, SiteSettings]);
      if (data.applied.length === 1) await slow.promise;
      return true;
    };
    data.works();
    await runInDurableObject(stub(object), (each) => each.alarm());
    // The next deploy waits until the older data is set up, so its own comes last.
    const { data: planned } = (await op(object, ana, "release.deploy", input("second"))).body;
    const ref = { cardId: "notes", revision: planned!["revision"] };
    expect((await upload(object, ana, "notes", ref.revision)).status).toBe(200);
    const switched = op(object, ana, "release.activate", { ...ref, manifest: input("second").manifest });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await live(object)).toMatchObject({ revision: first.revision });
    slow.resolve();
    expect((await switched).body).toMatchObject({ ok: true });
    await until(async () => (await live(object)).state === "confirmed");
    expect(await live(object)).toMatchObject({ revision: ref.revision });
    expect(data.applied).toHaveLength(2);
  });

  it("keeps the app from before until its deployer comes back, and says so", async () => {
    const { object } = await site();
    await publish(object, ana, toSite("web", ["web.example.com"]));
    await routed(object, "web");
    await alarm(object);
    expect(await live(object, "web")).toMatchObject({ state: "routing" });
    expect(await deletes(object)).toEqual([]);
    expect(await says(object, "web")).toContain("The app from before is still there");
  });

  it("keeps its address on the map when the version before had the same one for the same people", async () => {
    const { object, input } = await site({ first: true });
    const known = async () => {
      const state = (await (await call(object, ana, "/api/state")).json()) as {
        siteReleases: Record<string, { state: string; known?: boolean }>;
      };
      return state.siteReleases["notes"];
    };
    await breakData(object);
    for (const requestId of ["second", "third"]) {
      await cutOff(object, input(requestId));
      expect(await known()).toMatchObject({ state: "routing", known: true });
    }
    await cutOff(object, input("moved", ["other.example.com"]));
    expect(await known()).toMatchObject({ state: "routing" });
    expect(await known()).not.toHaveProperty("known");
    // Nobody saw that address yet, so the next version does not have it either.
    await cutOff(object, input("same", ["other.example.com"]));
    expect(await known()).not.toHaveProperty("known");
  });

  const configured = {
    kv: true,
    hooks: { mail: { target: { kind: "card", cardId: "api", path: "/in" } } },
    crons: { nightly: { schedule: "0 3 * * *", hook: "mail" } },
  };
  /** The timed runs that count, whatever arrived last: a Site takes nothing older than what it has. */
  const newest = (applied: readonly [string, SiteSettings][]) =>
    applied
      .map(([, settings]) => settings)
      .reduce((a, b) => (a.at > b.at ? a : b))
      .crons.map(({ name }) => name);
  /** This Worker has no op `site.configure`, so the tests call the method that it runs. */
  const configure = (object: string, config: object) =>
    runInDurableObject(stub(object), (each) =>
      (each as unknown as Kitshn)["configureSite"]!("notes", config, "ana", (commit: () => string) =>
        commit(),
      ),
    );
  it("numbers older timed runs below those of site.configure", async () => {
    const { object, input } = await site();
    const data = await breakData(object);
    await cutOff(object, input("only"));
    const kitshn = (await instance(object)) as unknown as Kitshn;
    const slow = Promise.withResolvers<void>();
    let began = 0;
    kitshn["syncSiteSettings"] = async (...args) => {
      if (++began === 1) await slow.promise;
      data.applied.push(args as [string, SiteSettings]);
      return true;
    };
    await runInDurableObject(stub(object), (each) => each.alarm());
    await until(() => began > 0);
    await configure(object, configured);
    slow.resolve();
    await (await instance(object)).backgroundDone();
    expect(newest(data.applied)).toEqual(["nightly"]);
  });

  it("says during a Pause that it goes on after Resume", async () => {
    const { object, input } = await site();
    await breakData(object);
    await cutOff(object, input("only"));
    expect((await op(object, ana, "pause.set", { paused: true })).body.ok).toBe(true);
    expect(await says(object)).toBe("Its new version is live. kitshn confirms its address after Resume.");
  });

  it("names the app from before, and not a share, once its address is confirmed", async () => {
    const { object } = await site();
    await publish(object, ana, toSite("web", ["web.example.com"]));
    await routed(object, "web");
    await inDb(object, (sql) => {
      sql.exec("UPDATE site_releases SET state='cleanup' WHERE card_id='web'");
      putWire(sql, wire("reader", { targetKind: "card", targetId: "web", who: "everyone", level: "view" }));
    });
    expect(await says(object, "web")).toBe(
      "Its new version is live. The app from before is still there, and only a deploy may remove it. Deploy it again.",
    );
  });

  it("does not keep an address on the map that the card has no more", async () => {
    const { object, input } = await site({ first: true });
    await breakData(object);
    await cutOff(object, input("second"));
    const config = await inDb(object, (sql) => getCard(sql, "notes")!.capabilities.workload!.config);
    const moved = await op(object, ana, "card.set_capability", {
      cardId: "notes",
      capability: "workload",
      config: { ...config, hostnames: ["other.example.com"], address: "other.example.com" },
    });
    expect(moved.body, JSON.stringify(moved.body)).toMatchObject({ ok: true });
    const state = (await (await call(object, ana, "/api/state")).json()) as {
      siteReleases: Record<string, { state: string; known?: boolean }>;
    };
    expect(state.siteReleases["notes"]).toMatchObject({ state: "routing" });
    expect(state.siteReleases["notes"]).not.toHaveProperty("known");
  });

  it("tries an old version again a minute after its data failed, and then less and less often", async () => {
    const { object, input } = await site();
    const data = await breakData(object);
    await cutOff(object, input("only"));
    await inDb(object, (sql) =>
      sql.exec("UPDATE site_releases SET plan=json_set(plan,'$.liveAt',?)", Date.now() - 20 * 86_400_000),
    );
    // Whatever was planned before is served, and the data still fails.
    for (let n = 0; n < 4; n++) await alarm(object);
    expect(data.alarms.length).toBeGreaterThan(1);
    const look = await runInDurableObject(
      stub(object),
      (each) => (each as unknown as { releaseLook: number }).releaseLook,
    );
    const [wait, any] = [look, (await alarmAt(object)) ?? Infinity].map((at) =>
      Math.round((at - Date.now()) / 60_000),
    );
    expect(wait, `next look in ${wait} minutes, next alarm of any kind in ${any}`).toBeLessThan(2);
  });

  it("is finished once the app from before went with its machine", async () => {
    const { object } = await site();
    await publish(object, ana, toSite("api", ["api.example.com"]));
    await routed(object, "api");
    await alarm(object);
    expect(await live(object, "api")).toMatchObject({ state: "routing" });
    expect((await op(object, ana, "card.delete", { cardId: "box" })).body, "the machine goes").toMatchObject({
      ok: true,
    });
    await alarm(object);
    await until(async () => (await live(object, "api")).state === "confirmed");
  });

  it("is finished although another Site gives no answer", async () => {
    const { object, input } = await site();
    await inDb(object, (sql) => {
      const workload = { driver: "site", appKey: "stuck", hostnames: ["stuck.example.com"] };
      putCard(
        sql,
        card("stuck", { roomId: "deployments", placeId: PLACE_EDGE_ID, capabilities: { workload } }),
      );
    });
    const data = await breakData(object);
    const other = input("stuck", ["stuck.example.com"]);
    await cutOff(object, { ...other, cardId: "stuck", manifest: { ...other.manifest, key: "stuck" } });
    await cutOff(object, input("only"));
    const kitshn = (await instance(object)) as unknown as Kitshn;
    const works = kitshn["syncSiteSettings"]!;
    kitshn["syncSiteSettings"] = (...args) => (args[0] === "stuck" ? new Promise(() => {}) : works(...args));
    data.works();
    // Only the limit for one Site is shorter here.
    const real = globalThis.setTimeout;
    const clock = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((run: () => void, ms?: number) =>
        real(run, ms === 10_000 ? 1_000 : ms)) as typeof setTimeout);
    try {
      await runInDurableObject(stub(object), (each) => each.alarm());
      await until(async () => (await live(object)).state === "confirmed");
      expect(await live(object, "stuck")).toMatchObject({ state: "routing", data_ready: 0 });
      // It counts as failed after a while, so the alarm tries it again.
      const failed = (sql: SqlStorage) =>
        sql
          .exec<{ at: number | null }>(
            "SELECT plan->>'$.dataFailed' AS at FROM site_releases WHERE card_id='stuck'",
          )
          .one().at;
      await until(async () => (await inDb(object, failed)) !== null);
    } finally {
      clock.mockRestore();
    }
  });

  describe("next to a version whose plan kitshn does not know", () => {
    const known = {
      hostnames: ["odd.example.com"],
      placeId: PLACE_EDGE_ID,
      roomId: "deployments",
      managesData: true,
      retire: null,
      tunnelId: null,
    };
    const without = (field: keyof typeof known) =>
      JSON.stringify({ ...known, [field]: undefined, liveAt: Date.now() - 5 * 60_000 });
    it.each<[string, string]>([
      ["no field", "{}"],
      ["no JSON", "private"],
      ["null", "null"],
      ["other types", JSON.stringify({ ...known, hostnames: "odd.example.com", liveAt: "yesterday" })],
      ...Object.keys(known).map(
        (field) => [`no ${field}`, without(field as keyof typeof known)] as [string, string],
      ),
    ])("finishes the healthy one and shows the map: %s", async (_, plan) => {
      const { object, input } = await site();
      const data = await breakData(object);
      const odd = input("odd", ["odd.example.com"]);
      await inDb(object, (sql) => {
        const workload = { driver: "site", appKey: "odd", hostnames: ["odd.example.com"] };
        putCard(
          sql,
          card("odd", { roomId: "deployments", placeId: PLACE_EDGE_ID, capabilities: { workload } }),
        );
        for (const [state, current] of [
          ["routing", 1],
          ["cleanup", 0],
        ] as const)
          sql.exec(
            "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan,activated,data_ready) VALUES(?,'odd','ana',?,'m',?,?,?,?,?)",
            `r-${state}`,
            state,
            state,
            current,
            plan,
            // The evidence of one is unreadable too.
            plan === "private" ? "private" : null,
            1,
          );
        sql.exec("INSERT OR REPLACE INTO site_heads(card_id,revision) VALUES('odd','r-routing')");
      });
      await cutOff(object, input("only"));
      const text = "Its new version is live, but kitshn cannot read how it was deployed. Deploy it again.";
      const map = async () =>
        (
          (await (await call(object, ana, "/api/state")).json()) as {
            waits: { address?: Record<string, { text: string }> };
          }
        ).waits.address?.["odd"]?.text;
      expect(await map()).toBe(text);
      data.works();
      await alarm(object);
      await until(async () => (await live(object)).state === "confirmed");
      expect(await live(object, "odd"), "nothing guesses for this one").toMatchObject({
        revision: "r-routing",
        state: "routing",
      });
      expect(await map()).toBe(text);
      expect((await op(object, ana, "release.inspect", {})).body.ok).toBe(true);
      const look = await inDb(object, (sql) => nextLook(unconfirmed(sql), Date.now()));
      expect(look === null || look > Date.now(), "the alarm does not spin").toBe(true);

      // What the card asks for works.
      const next = await publish(object, ana, {
        ...odd,
        cardId: "odd",
        manifest: { ...odd.manifest, key: "odd" },
      });
      await until(async () => (await live(object, "odd")).state === "confirmed");
      expect(await live(object, "odd")).toMatchObject({ revision: next.revision });
      expect(await map()).toBeUndefined();
    });
  });

  it("reads little for the words of 60 waiting Sites", async () => {
    const { object } = await site();
    const read = await inDb(object, (sql) => {
      const hosts = Array.from({ length: 60 }, (_, n) => [`s${n}`, `s${n}.example.com`] as const);
      for (const [id, host] of hosts) {
        putCard(
          sql,
          card(id, {
            roomId: "deployments",
            placeId: PLACE_EDGE_ID,
            capabilities: { workload: { driver: "site", appKey: id, hostnames: [host] } },
          }),
        );
        for (const kind of ["dns", "worker_route"])
          sql.exec("INSERT INTO cf_objects(kind,key,desired,applied) VALUES(?,?,'{}','{}')", kind, host);
        for (const kind of ["access_app", "access_policy"])
          sql.exec(
            "INSERT INTO cf_objects(kind,key,desired,applied) VALUES(?,?,'{}','{}')",
            kind,
            `${id}:${host}`,
          );
      }
      const graph = loadGraph(sql);
      const plan = (host: string) =>
        JSON.stringify({
          hostnames: [host],
          placeId: PLACE_EDGE_ID,
          roomId: "deployments",
          retire: null,
          managesData: true,
          liveAt: 1,
        });
      for (const [id, host] of hosts)
        sql.exec(
          "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan,activated,data_ready) VALUES(?,?,'ana','r','m','routing',1,?,?,1)",
          `r-${id}`,
          id,
          plan(host),
          routeEvidence(graph, id as never, Date.now()),
        );
      const cursors: { rowsRead: number }[] = [];
      const meter = {
        exec: (query: string, ...values: SqlStorageValue[]) => {
          const cursor = sql.exec(query, ...values);
          cursors.push(cursor);
          return cursor;
        },
      } as unknown as SqlStorage;
      expect(unconfirmedWaits(meter, graph, Date.now(), false).size).toBe(60);
      return cursors.reduce((sum, { rowsRead }) => sum + rowsRead, 0);
    });
    expect(read, `${read} rows for one reading of the map`).toBeLessThan(2_000);
  });

  it("can be deployed again after a failure that could not be written down", async () => {
    const { object, input } = await site();
    const data = await breakData(object);
    await cutOff(object, input("only"));
    // As when the rows of the day are used up: every write of a release fails for a while.
    await inDb(object, (sql) =>
      sql.exec(
        "CREATE TRIGGER daily_limit BEFORE UPDATE ON site_releases BEGIN SELECT RAISE(ABORT,'daily limit'); END",
      ),
    );
    await alarm(object).catch(() => {});
    await inDb(object, (sql) => sql.exec("DROP TRIGGER daily_limit"));
    data.works();
    await alarm(object);
    await (await instance(object)).backgroundDone();
    const ready = (await live(object)).data_ready;
    const { data: planned } = (await op(object, ana, "release.deploy", input("again"))).body;
    const ref = { cardId: "notes", revision: planned!["revision"] };
    await upload(object, ana, "notes", ref.revision);
    const answer = await call(object, ana, "/op/release.activate", {
      method: "POST",
      body: JSON.stringify({ ...ref, manifest: input("again").manifest }),
    });
    expect({ ready, deploy: answer.status }).toEqual({ ready: 1, deploy: 200 });
  });

  it("never asks for the same deploy again when another Room made that impossible", async () => {
    const { object } = await site();
    const ref = await publish(object, ana, toSite("web", ["web.example.com"]));
    await routed(object, "web");
    await inDb(object, (sql) => putCard(sql, { ...getCard(sql, "web")!, roomId: "elsewhere" }));
    const same = await op(object, ana, "release.activate", ref);
    const text = await says(object, "web");
    expect([same.body.ok, text]).toEqual([false, expect.not.stringContaining("Run the same deploy again")]);
  });

  it("numbers the newest settings highest, also when an older set-up takes longer than its time", async () => {
    const { object, input } = await site();
    const data = await breakData(object);
    await cutOff(object, input("first"));
    const kitshn = (await instance(object)) as unknown as Kitshn;
    const slow = Promise.withResolvers<void>();
    let began = 0;
    kitshn["syncSiteSettings"] = async (...args) => {
      if (++began === 1) await slow.promise;
      data.applied.push(args as [string, SiteSettings]);
      return true;
    };
    const real = globalThis.setTimeout;
    const clock = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((run: () => void, ms?: number) =>
        real(run, ms === 10_000 ? 200 : ms)) as typeof setTimeout);
    try {
      await runInDurableObject(stub(object), (each) => each.alarm());
      await until(() => began > 0);
      const next = input("second");
      const newer = { ...next, manifest: { ...next.manifest, active: configured as never } };
      const { revision } = await publish(object, ana, newer);
      slow.resolve();
      await (await instance(object)).backgroundDone();
      await until(async () => (await live(object)).state === "confirmed");
      expect(await live(object)).toMatchObject({ revision, data_ready: 1 });
      // The older one arrived last after all, so the newest go out once more.
      await until(() => data.applied.length === 3);
      expect(newest(data.applied)).toEqual(["nightly"]);
      expect(data.applied.at(-1)![1].crons).toMatchObject([{ name: "nightly" }]);
    } finally {
      clock.mockRestore();
    }
  });

  describe("the settings of a live Site", () => {
    const waiting = (object: string) =>
      inDb(object, (sql) => pendingCapabilitySync(sql).filter(({ capability }) => capability === "data"));
    const due = (object: string) =>
      inDb(object, (sql) => sql.exec("UPDATE capability_sync SET retry_at=1 WHERE retry_at IS NOT NULL"));
    const waits = async (object: string) => {
      const state = (await (await call(object, ana, "/api/state")).json()) as {
        waits: { settings?: Record<string, string> };
      };
      return state.waits.settings;
    };
    /** When the alarm comes, apart from the usage tick. */
    const nextAlarm = (object: string) =>
      runInDurableObject(stub(object), (each, { storage }) =>
        (each as unknown as { nextAlarm(...args: unknown[]): number })["nextAlarm"](
          storage.sql,
          Date.now(),
          null,
          false,
        ),
      );
    /** The time in the row alone brings the alarm, also in an object that knows nothing else. */
    const comesBack = async (object: string) => {
      const retryAt = (await waiting(object))[0]!.retryAt!;
      const soon = Date.now() + 10_000;
      const at = (time: number) =>
        inDb(object, (sql) => {
          sql.exec("UPDATE capability_sync SET retry_at=? WHERE capability='data'", time);
          forgetWaiting(sql);
        });
      await at(soon);
      expect(await nextAlarm(object)).toBe(soon);
      await at(retryAt);
    };
    /** The ten seconds for one Site take two here. */
    const shorter = async (body: () => Promise<void>) => {
      const real = globalThis.setTimeout;
      const clock = vi
        .spyOn(globalThis, "setTimeout")
        .mockImplementation(((run: () => void, ms?: number) =>
          real(run, ms === 10_000 ? 2_000 : ms)) as typeof setTimeout);
      try {
        await body();
      } finally {
        clock.mockRestore();
      }
    };
    /** A confirmed Site whose storage breaks after that. */
    async function confirmed() {
      const { object, input } = await site({ first: true });
      await byHand(object);
      const data = await breakData(object);
      return { object, input, data };
    }

    it("reach its storage with one call, and nothing waits after that", async () => {
      const { object, data } = await confirmed();
      data.works();
      await configure(object, configured);
      await alarm(object);
      await alarm(object);
      expect(data.applied).toHaveLength(1);
      expect(await waiting(object)).toEqual([]);
    });

    it("are tried again after a failure, less and less often, and the card says it after a while", async () => {
      const { object, data } = await confirmed();
      await configure(object, configured);
      await alarm(object);
      const tries = data.alarms.length;
      expect(tries, "no second try at once").toBe(1);
      const [change] = await waiting(object);
      const wait = change!.retryAt! - Date.now();
      expect(wait).toBeGreaterThan(30_000);
      await comesBack(object);
      expect(await waits(object)).toBeUndefined();
      for (let n = 0; n < 2; n++) {
        await due(object);
        await alarm(object);
      }
      expect(data.alarms).toHaveLength(tries + 2);
      expect((await waiting(object))[0]!.retryAt! - Date.now()).toBeGreaterThan(2 * wait);
      expect(await waits(object)).toEqual({ notes: "timed runs" });
      data.works();
      await due(object);
      await alarm(object);
      expect(newest(data.applied)).toEqual(["nightly"]);
      expect(await waiting(object)).toEqual([]);
      expect(await waits(object)).toBeUndefined();
    });

    it("are read again after every write, and only then", async () => {
      const { object } = await confirmed();
      const reads = () =>
        inDb(object, (sql) => {
          const kept = waitingSettings(sql);
          const again = captureCapabilitySync(sql, "site");
          expect(again.length, "what is kept is what is there").toBe(kept.length);
          expect(again).toMatchObject(kept);
          expect(waitingSettings(sql), "nothing new is read").toBe(kept);
          return kept.map((row) => [row.error !== null, row.retryAt !== null]);
        });
      expect(await reads()).toEqual([]);
      await inDb(object, (sql) => markCapabilityDesired(sql, "notes", "data", 9));
      expect(await reads(), "a change").toEqual([[false, false]]);
      const change = () => inDb(object, (sql) => dataSync(sql, "notes" as never)!.generation);
      const note = async (missing: string | null) => {
        const generation = await change();
        await inDb(object, (sql) => noteHandOver(sql, "notes" as never, generation, missing));
      };
      await note("searches");
      expect(await reads(), "a failure").toEqual([[true, true]]);
      await note(null);
      expect(await reads(), "taken").toEqual([]);
      await note("searches");
      expect(await reads(), "failed after that").toEqual([[true, true]]);
      await inDb(object, (sql) => deleteCard(sql, "notes"));
      expect(await reads(), "its Card is gone").toEqual([]);
    });

    it("make several changes wait no longer than two tries at a Site that hangs", async () => {
      const { object } = await confirmed();
      const kitshn = (await instance(object)) as unknown as Kitshn;
      const sent: string[][] = [];
      kitshn["syncSiteSettings"] = (_, settings) => {
        sent.push((settings as SiteSettings).crons.map(({ name }) => name));
        return new Promise(() => {});
      };
      const named = (name: string) => ({ ...configured, crons: { [name]: configured.crons.nightly } });
      await shorter(async () => {
        const began = Date.now();
        await Promise.all(["a", "b", "c", "d"].map((name) => configure(object, named(name))));
        expect(Date.now() - began, "two seconds for each").toBeLessThan(5_500);
      });
      expect(sent).toEqual([["a"], ["d"]]);
    });

    it("leave the open pages of all Sites and the machines alone when the words on the card change", async () => {
      const { object, data } = await confirmed();
      const kitshn = (await instance(object)) as unknown as Kitshn;
      await inDb(object, (sql) => {
        const workload = { driver: "site", appKey: "open", hostnames: [] };
        const capabilities = { workload, data: { state: true, live: true } };
        putCard(sql, card("open", { roomId: "deployments", placeId: PLACE_EDGE_ID, capabilities }));
      });
      await configure(object, configured);
      await alarm(object);
      const closed = vi.fn(async () => {});
      const said = vi.fn();
      kitshn["closeSiteSockets"] = closed;
      const real = kitshn["broadcast"]!;
      kitshn["broadcast"] = (...args) => (said(), real.apply(kitshn, args));
      const told: number[] = [];
      for (let n = 0; n < 3; n++) {
        if (n === 2) data.works();
        await due(object);
        said.mockClear();
        await alarm(object);
        told.push(said.mock.calls.length);
      }
      // Each full alarm says something of its own.
      const own = told[0]!;
      expect(told, "the third failure and the end of it").toEqual([own, own + 1, own + 1]);
      expect(closed).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      "keep the alarm when nobody can read the map (settings wait: %s)",
      async (open) => {
        const { object } = await confirmed();
        await inDb(object, (sql) => {
          if (open) markCapabilityDesired(sql, "notes", "data", 9);
        });
        const planned = await runInDurableObject(stub(object), async (each, { storage }) => {
          // As a newer kitshn can leave it to an older one that somebody brings back.
          storage.sql.exec(
            "UPDATE members SET verifier='future' WHERE id=(SELECT id FROM members WHERE verifier='repo' LIMIT 1)",
          );
          expect(() => loadGraph(storage.sql)).toThrow();
          await storage.deleteAlarm();
          await each.ring();
          return storage.getAlarm();
        });
        expect(planned).not.toBeNull();
      },
    );

    it("clear the storage also when kitshn stops after a try that nobody knows the end of", async () => {
      const { object, data } = await confirmed();
      data.works();
      await configure(object, configured);
      await alarm(object);
      const kitshn = (await instance(object)) as unknown as Kitshn;
      // A deploy sends them again and gets no answer. Then somebody takes the timed run out, and kitshn stops.
      data.breaks();
      await runInDurableObject(stub(object), () => kitshn["handOver"]!("notes"));
      kitshn["syncSiteSettings"] = () => new Promise(() => {});
      void configure(object, { state: true }).catch(() => {});
      await until(async () => (await waiting(object))[0]?.error === null);
      await runInDurableObject(stub(object), (_, state) => state.abort("The object stopped.")).catch(
        () => {},
      );
      const after = await breakData(object);
      after.works();
      await alarm(object);
      expect(after.applied.map(([, { crons }]) => crons)).toEqual([[]]);
      expect(await waiting(object)).toEqual([]);
    });

    it("take the rows that an older kitshn left, in every state", async () => {
      const { object } = await confirmed();
      const kitshn = (await instance(object)) as unknown as Kitshn;
      const sent = new Set<string>();
      kitshn["syncSiteSettings"] = async (id) => !!sent.add(id as string);
      const never: string[] = [];
      await inDb(object, (sql) => {
        const site = (id: string, data: object | null, driver = "site") => {
          const workload = { driver, appKey: id, hostnames: [] };
          const capabilities = data ? { workload, data } : { workload };
          putCard(sql, card(id, { roomId: "deployments", placeId: PLACE_EDGE_ID, capabilities } as never));
        };
        const row = (
          id: string,
          desired: number | null,
          applied: number | null,
          error: string | null,
          at: number | null,
        ) =>
          sql.exec(
            "INSERT INTO capability_sync(card_id,capability,desired_version,applied_version,error,retry_at) VALUES(?,'data',?,?,?,?)",
            id,
            desired,
            applied,
            error,
            at,
          );
        for (const [name, data] of [
          ["needs", configured],
          ["plain", { state: true }],
        ] as const)
          for (const applied of [null, 1])
            for (const [at, error] of [
              [null, null],
              [1, "Cloudflare reconciliation failed."],
            ] as const) {
              const id = `${name}-${applied ?? "never"}-${at ?? "new"}`;
              site(id, data);
              row(id, 2, applied, error, at);
              if (name === "plain" && applied === null) never.push(id);
            }
        site("went", null);
        row("went", null, 1, null, null);
        forgetWaiting(sql);
      });
      for (let n = 0; n < 2; n++) await alarm(object);
      expect(await waiting(object)).toEqual([]);
      expect(
        never.filter((id) => sent.has(id)),
        "no object for these",
      ).toEqual([]);
      expect(sent.size).toBe(7);
      expect(sent).toContain("went");
    });

    it("go out once when two alarms run at once", async () => {
      const { object } = await confirmed();
      await configure(object, configured);
      await due(object);
      const kitshn = (await instance(object)) as unknown as Kitshn;
      let calls = 0;
      kitshn["syncSiteSettings"] = async () => {
        calls++;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return true;
      };
      await Promise.all([alarm(object), alarm(object)]);
      expect(calls).toBe(1);
      expect(await waiting(object)).toEqual([]);
    });

    it("still wait when they changed while the ones before were on their way", async () => {
      const { object } = await confirmed();
      const kitshn = (await instance(object)) as unknown as Kitshn;
      const slow = Promise.withResolvers<boolean>();
      const sent: string[][] = [];
      kitshn["syncSiteSettings"] = (_, settings) => {
        sent.push((settings as SiteSettings).crons.map(({ name }) => name));
        return sent.length === 1 ? slow.promise : Promise.resolve(true);
      };
      const before = configure(object, configured);
      await until(() => sent.length === 1);
      // As a change that brings no hand-over of its own, such as Undo of a deleted Card.
      await inDb(object, (sql) => {
        const notes = getCard(sql, "notes")!;
        const config = { ...configured, crons: { weekly: configured.crons.nightly } };
        putCard(sql, {
          ...notes,
          capabilities: { ...notes.capabilities, data: { ...notes.capabilities.data!, config } },
        });
        markCapabilityDesired(sql, "notes", "data", 9);
      });
      slow.resolve(true);
      await before;
      // The alarm that the change planned can come first.
      await alarm(object);
      await until(() => sent.length === 2);
      expect(sent).toEqual([["nightly"], ["weekly"]]);
      expect(await waiting(object)).toEqual([]);
    });

    const searches = { collections: { tasks: { compoundIndexes: [{ where: ["a"], sort: "createdAt" }] } } };
    it.each([
      ["needs none", PLACE_EDGE_ID, { state: true }],
      ["has only indexes, on a machine", "box", searches],
    ])("go nowhere either for a new Site that %s", async (_, placeId, config) => {
      const { object, data } = await confirmed();
      data.works();
      await inDb(object, (sql) => {
        const capabilities = { workload: { driver: "site", appKey: "new", hostnames: [] }, data: config };
        putCard(sql, card("new", { roomId: "deployments", placeId, capabilities } as never));
        markCapabilityDesired(sql, "new", "data", 1);
      });
      await alarm(object);
      expect(data.applied).toEqual([]);
      expect(await waiting(object)).toEqual([]);
    });

    it("are not sent twice when the alarm comes while they are on their way", async () => {
      const { object } = await confirmed();
      const kitshn = (await instance(object)) as unknown as Kitshn;
      const slow = Promise.withResolvers<boolean>();
      let calls = 0;
      kitshn["syncSiteSettings"] = () => (calls++, slow.promise);
      const changed = configure(object, configured);
      await until(() => calls === 1);
      const ran = alarm(object);
      await new Promise((resolve) => setTimeout(resolve, 100));
      slow.resolve(true);
      await Promise.all([changed, ran]);
      await alarm(object);
      expect(calls).toBe(1);
      expect(await waiting(object)).toEqual([]);
    });

    it("wait again when they fail after Cloudflare had the change", async () => {
      const { object } = await confirmed();
      expect(await waiting(object)).toEqual([]);
      const kitshn = (await instance(object)) as unknown as Kitshn;
      let calls = 0;
      kitshn["syncSiteSettings"] = async () => ++calls > 1;
      // As the deploy does it, whose change the reconciler settled before.
      await runInDurableObject(stub(object), () => kitshn["handOver"]!("notes"));
      expect(await waiting(object)).toHaveLength(1);
      await due(object);
      await alarm(object);
      expect(calls).toBe(2);
      expect(await waiting(object)).toEqual([]);
    });

    it("go nowhere when the Site needs none, because that would make an object for it", async () => {
      const { object, data } = await confirmed();
      data.works();
      await configure(object, { state: true });
      await alarm(object);
      expect(data.applied).toEqual([]);
      expect(await waiting(object)).toEqual([]);
      // The last timed run goes too.
      await configure(object, configured);
      await configure(object, { state: true });
      await alarm(object);
      expect(newest(data.applied)).toEqual([]);
      expect(data.applied).toHaveLength(2);
    });

    it("are tried again also when the failure could not be written down", async () => {
      const { object, data } = await confirmed();
      await inDb(object, (sql) =>
        sql.exec(
          "CREATE TRIGGER daily_limit BEFORE UPDATE OF error ON capability_sync WHEN NEW.error IS NOT NULL BEGIN SELECT RAISE(ABORT,'daily limit'); END",
        ),
      );
      await configure(object, configured);
      await alarm(object).catch(() => {});
      await inDb(object, (sql) => sql.exec("DROP TRIGGER daily_limit"));
      data.works();
      await alarm(object);
      expect(newest(data.applied)).toEqual(["nightly"]);
      expect(await waiting(object)).toEqual([]);
    });

    it("are not lost when kitshn stops while they are on their way", async () => {
      const { object } = await confirmed();
      const kitshn = (await instance(object)) as unknown as Kitshn;
      // The change is written, and then the object stops before anything else.
      kitshn["syncSiteSettings"] = () => new Promise(() => {});
      kitshn["scheduleAlarm"] = async () => {};
      void configure(object, configured).catch(() => {});
      await until(async () => (await waiting(object)).length === 1);
      await runInDurableObject(stub(object), (_, state) => state.abort("The object stopped.")).catch(
        () => {},
      );
      const data = await breakData(object);
      data.works();
      await alarm(object);
      expect(newest(data.applied)).toEqual(["nightly"]);
      expect(await waiting(object)).toEqual([]);
    });

    it("wait for their next try when only the indexes failed, and the version is confirmed", async () => {
      const { object, input } = await site();
      const kitshn = (await instance(object)) as unknown as Kitshn;
      let calls = 0;
      kitshn["syncSiteSettings"] = async () => ++calls > 1;
      await publish(object, ana, input("only"));
      await until(async () => (await live(object)).state === "confirmed");
      await alarm(object);
      expect(calls).toBe(1);
      expect(await waiting(object)).toMatchObject([{ error: expect.stringContaining("did not take") }]);
      await due(object);
      await alarm(object);
      expect(calls).toBe(2);
      expect(await waiting(object)).toEqual([]);
    });

    it("reach their storage also when the reconciler is off", async () => {
      const { object, data } = await confirmed();
      await (await instance(object)).stopReconciler();
      await configure(object, configured);
      await comesBack(object);
      data.works();
      await due(object);
      await alarm(object);
      expect(newest(data.applied)).toEqual(["nightly"]);
      expect(await waiting(object)).toEqual([]);
    });

    /** What the storage answers, also to a kitshn that slept meanwhile. */
    const answers = async (
      object: string,
      answer: (...args: unknown[]) => Promise<boolean>,
      body: () => Promise<void>,
    ) => {
      const proto = Object.getPrototypeOf(await instance(object)) as Kitshn;
      proto["syncSiteSettings"] = answer;
      try {
        await body();
      } finally {
        delete proto["syncSiteSettings"];
      }
    };
    const minutes = (at: number | null) => Math.round((at! - Date.now()) / 60_000);
    it("wait longer each time although kitshn sleeps between two tries, and after a day once a day", async () => {
      const { object } = await site();
      const indexes = { collections: { tasks: { compoundIndexes: [{ where: ["a"], sort: "createdAt" }] } } };
      await answers(
        object,
        () => Promise.reject(new Error("No answer.")),
        async () => {
          await configure(object, { ...configured, ...indexes });
          const seen: number[] = [];
          for (let n = 0; n < 32; n++) {
            await evictDurableObject(stub(object));
            await due(object);
            await alarm(object);
            seen.push(minutes((await waiting(object))[0]!.retryAt));
            if (n === 0) expect(await waits(object)).toBeUndefined();
            if (n === 1) expect(await waits(object)).toEqual({ notes: "timed runs and searches" });
          }
          expect(seen.slice(0, 7)).toEqual([2, 4, 8, 16, 32, 60, 60]);
          expect(seen.slice(-4)).toEqual([60, 1_440, 1_440, 1_440]);
        },
      );
    });

    it("do not hold up the end of a share when the Site gives no answer", async () => {
      const { object } = await confirmed();
      await configure(object, configured);
      await alarm(object);
      const kitshn = (await instance(object)) as unknown as Kitshn;
      let asked = 0;
      kitshn["syncSiteSettings"] = () => (asked++, new Promise(() => {}));
      await due(object);
      await inDb(object, (sql) =>
        putWire(
          sql,
          wire("gone", {
            targetKind: "card",
            targetId: "notes",
            who: "everyone",
            level: "view",
            endsAt: Date.now() - 1,
          }),
        ),
      );
      const push = kitshn["pushGrants"]!;
      let grants = 0;
      kitshn["pushGrants"] = (...args) => (grants++, push.apply(kitshn, args));
      await shorter(async () => {
        const began = Date.now();
        await runInDurableObject(stub(object), (each) => each.ring());
        expect(Date.now() - began, "the whole alarm").toBeLessThan(1_500);
        expect(asked).toBe(1);
        expect(grants, "machines hear of it").toBeGreaterThan(0);
        expect(
          await inDb(object, (sql) => sql.exec("SELECT 1 FROM wires WHERE id='gone'").toArray()),
        ).toEqual([]);
        await (await instance(object)).backgroundDone();
      });
    });

    it("do not spin when a later failure cannot be written down", async () => {
      const { object, data } = await confirmed();
      await configure(object, configured);
      await due(object);
      await inDb(object, (sql) =>
        sql.exec(
          "CREATE TRIGGER daily_limit BEFORE UPDATE OF error ON capability_sync WHEN NEW.error IS NOT NULL BEGIN SELECT RAISE(ABORT,'daily limit'); END",
        ),
      );
      await alarm(object);
      expect(data.alarms).toHaveLength(2);
      expect(await nextAlarm(object)).toBeGreaterThan(Date.now() + 30_000);
      await inDb(object, (sql) => sql.exec("DROP TRIGGER daily_limit"));
    });

    it("belong to their storage alone, whatever happens at Cloudflare", async () => {
      const { object, data } = await confirmed();
      await configure(object, configured);
      const noted = await waiting(object);
      const kitshn = (await instance(object)) as unknown as Kitshn;
      const reconcile = kitshn["reconcile"]!;
      kitshn["reconcile"] = () => Promise.reject(new Error("Cloudflare is away."));
      for (let n = 0; n < 3; n++) await alarm(object);
      expect(data.alarms).toHaveLength(1);
      expect(await waiting(object)).toEqual(noted);
      // Taken once, it is done, also while Cloudflare is still away.
      data.works();
      await due(object);
      for (let n = 0; n < 2; n++) await alarm(object);
      expect(data.applied).toHaveLength(1);
      expect(await waiting(object)).toEqual([]);
      kitshn["reconcile"] = reconcile;
    });

    it("end with the newest ones although an older call arrives last, at a Site that restarted", async () => {
      const { object } = await confirmed();
      const slow = Promise.withResolvers<void>();
      let calls = 0;
      // It knows no number any more, so it takes what comes.
      let holds: string[] = [];
      const kitshn = (await instance(object)) as unknown as Kitshn;
      kitshn["syncSiteSettings"] = async (...args) => {
        if (++calls === 1) await slow.promise;
        holds = (args[1] as SiteSettings).crons.map(({ name }) => name);
        return true;
      };
      await shorter(async () => {
        const old = { ...configured, crons: { old: { schedule: "0 1 * * *", hook: "mail" } } };
        await Promise.all([configure(object, old), configure(object, configured)]);
        expect(holds).toEqual(["nightly"]);
        slow.resolve();
        await until(() => calls === 3);
        await (await instance(object)).backgroundDone();
      });
      expect(holds).toEqual(["nightly"]);
      expect(await waiting(object)).toEqual([]);
    });

    it("go out for ten Sites at a time, however many fail at once", async () => {
      const { object } = await site();
      await byHand(object);
      const kitshn = (await instance(object)) as unknown as Kitshn;
      const asked: string[] = [];
      let now = 0;
      let most = 0;
      kitshn["syncSiteSettings"] = async (id) => {
        asked.push(id as string);
        most = Math.max(most, ++now);
        await new Promise((resolve) => setTimeout(resolve, 20));
        now--;
        return false;
      };
      await inDb(object, (sql) => {
        for (let n = 0; n < 100; n++) {
          const workload = { driver: "site", appKey: `many-${n}`, hostnames: [] };
          putCard(
            sql,
            card(`many-${n}`, {
              roomId: "deployments",
              placeId: PLACE_EDGE_ID,
              capabilities: { workload, data: configured },
            }),
          );
          markCapabilityDesired(sql, `many-${n}`, "data", 1);
        }
      });
      const writes = () => inDb(object, (sql) => totalChanges(sql));
      const before = await writes();
      const began = Date.now();
      await alarm(object);
      expect(Date.now() - began, "one wake").toBeLessThan(5_000);
      expect([asked.length, most]).toEqual([10, 10]);
      expect((await writes()) - before, "rows of one wake").toBeLessThan(60);
      expect(await nextAlarm(object), "the rest comes with the next one").toBeLessThanOrEqual(
        Date.now() + 60_000,
      );
      for (let n = 0; n < 9; n++) {
        await due(object);
        await alarm(object);
      }
      expect(new Set(asked).size, "nobody waits behind those that fail").toBe(100);
    });
  });
});

describe("map release recovery", () => {
  it("recovers the same Card, files and activation after each lost reply", async () => {
    const object = await seed();
    const input = staticInput();
    const { requestId, files } = input.siteDrop;
    const created = await op(object, ana, "card.create", input);
    expect(created.body).toMatchObject({ ok: true });
    await evictDurableObject(stub(object));
    expect((await op(object, ana, "card.create", input)).body).toEqual(created.body);
    const cardId = created.body.data!["cardId"] as string;
    const inspect = async () => (await op(object, ana, "release.inspect", { requestId })).body.data;
    expect(await inspect()).toMatchObject([{ state: "deploy", cardId, draft: input }]);
    expect((await op(object, shop, "release.inspect", { requestId })).body.data).toEqual([]);
    const manifest = { key: "site", move: false, hostnames: [], files };
    const start = () => op(object, ana, "release.deploy", { cardId, requestId, manifest });
    const first = await start();
    expect(first.body).toMatchObject({ ok: true, data: { state: "staging" } });
    expect((await start()).body).toEqual(first.body);
    const ref = { cardId, revision: first.body.data!["revision"] };
    const missing = async () => (await op(object, ana, "release.missing", ref)).body;
    expect(await missing()).toMatchObject({ ok: true, data: { count: 1, files } });
    expect((await op(object, shop, "release.missing", ref)).body.ok).toBe(false);
    const activate = () => op(object, ana, "release.activate", { ...ref, manifest });
    expect((await activate()).body.error?.message).toContain("1 files");
    const sent = await upload(object, ana, cardId, ref.revision);
    expect(sent.status).toBe(200);
    // Graceful eviction waits for the upload response stream to close.
    await sent.text();
    await evictDurableObject(stub(object));
    expect(await missing()).toMatchObject({ data: { count: 0, files: [] } });
    const tabs = await Promise.all([activate(), activate()]);
    expect(tabs.some((x) => x.body.ok)).toBe(true);
    await evictDurableObject(stub(object));
    expect(await inspect()).toMatchObject([{ ...ref, state: "confirmed", routedAt: null }]);
    expect((await op(object, ana, "release.activate", ref)).body.data).toMatchObject({ state: "confirmed" });
    expect(await inspect()).toMatchObject([{ ...ref, state: "confirmed" }]);
    expect((await op(object, ana, "release.cancel", { requestId })).body.ok).toBe(false);
    expect(
      await inDb(object, (sql) =>
        sql
          .exec(
            "SELECT count(*) AS n FROM changes WHERE summary=?",
            "release.deploy " + cardId + " " + ref.revision,
          )
          .one(),
      ),
    ).toMatchObject({ n: 1 });
    expect(
      await inDb(object, (sql) =>
        sql.exec("SELECT count(*) AS n FROM site_releases WHERE card_id=?", cardId).one(),
      ),
    ).toMatchObject({ n: 1 });
  });
});

it.each(["pending", "approved", "staged"])("fences a %s release Ask on cancellation", async (phase) => {
  const object = await seed();
  const guest = { verifier: "person", externalId: "guest@example.com" };
  const request = (name: string, input: unknown) => op(object, guest, name, input);
  await inDb(object, (sql) => {
    putMember(sql, {
      id: "guest",
      kind: "leaf",
      verifier: "person",
      externalId: guest.externalId,
      body: { name: "Guest" },
    });
    putWire(sql, wire("ask-guest", { targetId: "deployments", who: "guest", asks: "ana" }));
  });
  const input = staticInput();
  const { requestId, files } = input.siteDrop;
  const inspect = async () => (await request("release.inspect", { requestId })).body.data;
  const ask = await request("card.create", input);
  const { askId } = ask.body;
  expect(ask.body).toMatchObject({ ok: false, askId: expect.any(String) });
  expect(await inspect()).toMatchObject([{ state: "create", askId }]);
  expect((await op(object, guest, "command.status", { requestId })).body.data).toMatchObject({
    outcome: "ask",
    askId,
  });
  const reason = async () =>
    ((await op(object, guest, "ask.read", { askId })).body.data!["nextAction"] as { reason: string }).reason;
  if (phase === "pending") {
    expect((await request("release.cancel", { requestId })).body.ok).toBe(true);
    expect([await reason(), await inspect()]).toEqual(["cancelled", []]);
    return;
  }
  const approved = await op(object, ana, "ask.answer", {
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  });
  expect(approved.body).toMatchObject({ ok: true });
  if (phase === "approved") {
    expect((await request("release.cancel", { requestId })).body.ok).toBe(true);
    expect([await reason(), await inspect()]).toEqual(["cancelled", []]);
    expect((await request("card.create", input)).body.ok).toBe(false);
    return;
  }
  const created = await request("card.create", input);
  expect(created.body).toMatchObject({ ok: true });
  const cardId = created.body.data!["cardId"] as string;
  const manifest = { key: "site", move: false, hostnames: [], files };
  const start = () => request("release.deploy", { cardId, requestId, manifest });
  await evictDurableObject(stub(object));
  expect(await inspect()).toMatchObject([{ state: "deploy", askId: null }]);
  expect((await op(object, ana, "release.inspect", { requestId })).body.data).toEqual([]);
  const staged = await start();
  expect(staged.body).toMatchObject({ ok: true, data: { state: "staging" } });
  const ref = { cardId, revision: staged.body.data!["revision"] };
  expect(await inspect()).toMatchObject([{ ...ref, state: "staging" }]);
  const readiness = async () =>
    (
      await op(object, guest, "state.readiness", {
        _passive: true,
        call: { op: "release.activate", input: ref },
      })
    ).body.data;
  expect(await readiness()).toMatchObject({ reason: "staging" });
  expect((await request("release.cancel", { requestId })).body.ok).toBe(true);
  expect((await op(object, guest, "release.missing", ref)).body.ok).toBe(false);
  expect(await inspect()).toEqual([]);
  expect((await start()).body.ok).toBe(false);
  expect(await inDb(object, (sql) => activeSiteRevision(sql, cardId))).toBe("");
});

it("keeps changed files off the approved revision, limits missing paths and prevents a reassigned login from recovering it", async () => {
  const object = await seed();
  const input = staticInput();
  const { requestId } = input.siteDrop;
  const base = input.siteDrop.files[0]!;
  input.siteDrop.files = Array.from({ length: 105 }, (_, i) => ({
    ...base,
    path: "page-" + String(i).padStart(3, "0") + ".html",
  }));
  const cardId = (await op(object, ana, "card.create", input)).body.data!["cardId"] as string;
  const manifest = { key: "site", move: false, hostnames: [], files: input.siteDrop.files };
  const start = await op(object, ana, "release.deploy", { cardId, requestId, manifest });
  const ref = { cardId, revision: start.body.data!["revision"] };
  const remaining = (await op(object, ana, "release.missing", ref)).body.data!;
  expect(remaining["count"]).toBe(105);
  expect(remaining["files"]).toHaveLength(100);
  expect(JSON.stringify((await op(object, ana, "release.inspect", {})).body.data)).not.toContain("page-");
  const changed = { ...input.siteDrop, requestId: crypto.randomUUID(), files: [base] };
  expect(
    (await op(object, ana, "release.deploy", { cardId, requestId, manifest: { ...manifest, files: [base] } }))
      .body.ok,
  ).toBe(false);
  const revise = () => op(object, ana, "release.revise", { requestId, siteDrop: changed });
  expect((await revise()).body.ok).toBe(true);
  expect((await revise()).body.ok).toBe(false);
  expect((await op(object, ana, "release.missing", ref)).body.ok).toBe(false);
  const next = await op(object, ana, "release.deploy", {
    cardId,
    requestId: changed.requestId,
    manifest: { ...manifest, files: [base] },
  });
  expect(next.body).toMatchObject({ ok: true, data: { state: "staging" } });
  expect(next.body.data!["revision"]).not.toBe(ref.revision);
  const replacement = { verifier: "person", externalId: "another@example.com" };
  await inDb(object, (sql) => {
    sql.exec("UPDATE members SET external_id=? WHERE id='ana'", replacement.externalId);
  });
  expect((await op(object, replacement, "release.inspect", { cardId })).body.data).toEqual([]);
  expect(
    (await op(object, replacement, "release.missing", { cardId, revision: next.body.data!["revision"] })).body
      .ok,
  ).toBe(false);
  expect((await op(object, replacement, "release.cancel", { requestId: changed.requestId })).body.ok).toBe(
    false,
  );
});

it("refuses a changed audience between Card creation and release without attaching an address", async () => {
  const object = await seed();
  const input = staticInput();
  const { requestId, files } = input.siteDrop;
  const cardId = (await op(object, ana, "card.create", input)).body.data!["cardId"] as string;
  await inDb(object, (sql) => {
    putWire(sql, wire("extra", { targetId: "deployments", who: "everyone", level: "view" }));
  });
  const manifest = { key: "site", move: false, hostnames: [], files };
  expect((await op(object, ana, "release.deploy", { cardId, requestId, manifest })).body.ok).toBe(false);
  expect((await op(object, ana, "release.inspect", { requestId })).body.data).toMatchObject([
    { state: "changed" },
  ]);
  expect(
    (
      await op(object, ana, "release.revise", {
        requestId,
        siteDrop: { ...input.siteDrop, requestId: crypto.randomUUID() },
      })
    ).body.ok,
  ).toBe(false);
  expect(await inDb(object, (sql) => activeSiteRevision(sql, cardId))).toBe("");
});

it.each([null, "lunch.example.com"])(
  "finishes a static drop without another activation for %s",
  async (hostname) => {
    const object = await seed(!hostname);
    const input = staticInput(hostname);
    const { requestId, files } = input.siteDrop;
    const cardId = (await op(object, ana, "card.create", input)).body.data!["cardId"] as string;
    const manifest = { key: "site", move: false, hostnames: hostname ? [hostname] : [], files };
    const started = await op(object, ana, "release.deploy", { cardId, requestId, manifest });
    const revision = started.body.data!["revision"];
    await (await upload(object, ana, cardId, revision)).text();
    const result = await op(object, ana, "release.activate", { cardId, revision, manifest });
    expect(result.body.data).toMatchObject({ state: hostname ? "routing" : "confirmed" });
    if (hostname) {
      // Reproduce a new audience between activation and a fresh provider observation.
      await inDb(object, (sql) => {
        sql.exec(
          "UPDATE site_releases SET state='routing',routed_at=NULL WHERE card_id=? AND current=1",
          cardId,
        );
      });
      const { id: _id, ...grant } = wire("added", {
        targetKind: "card",
        targetId: cardId,
        who: "everyone",
        level: "view",
      });
      expect((await op(object, ana, "wire.set", { ...grant, wireId: null })).body.ok).toBe(true);
      await routed(object, cardId);
    }
    expect((await op(object, ana, "release.inspect", { requestId })).body.data).toMatchObject([
      { state: "confirmed", routedAt: hostname ? expect.any(Number) : null },
    ]);
  },
);
it.each(["web.example.com", "bad host", "outside.org"])(
  "rejects %s before reserving a Card",
  async (hostname) => {
    const object = await seed(true);
    const input = staticInput(hostname);
    expect((await op(object, ana, "card.create", input)).body.ok).toBe(false);
    expect(await inDb(object, (sql) => sql.exec("SELECT 1 FROM site_drops").toArray())).toEqual([]);
  },
);

it("requests passkey proof for revision, then refuses a changed Room without fencing the old draft", async () => {
  const object = await seed();
  const input = staticInput();
  const { requestId } = input.siteDrop;
  const cardId = (await op(object, ana, "card.create", input)).body.data!["cardId"];
  await inDb(object, (sql) => putWire(sql, wire("w-owner", { needsPasskey: true })));
  const body = { requestId, siteDrop: { ...input.siteDrop, requestId: crypto.randomUUID() } };
  expect((await op(object, ana, "release.revise", body)).body.error?.code).toBe("passkey");
  expect((await op(object, ana, "release.inspect", { cardId })).body.data).toMatchObject([
    { state: "locked", cardId: null },
  ]);
  const response = await call(object, { ...ana, passkeyApp: true }, "/op/passkey/release.revise", {
    method: "POST",
    body: JSON.stringify(body),
  });
  expect(await response.json()).toMatchObject({ ok: false, error: { code: "refused" } });
  await inDb(object, (sql) => putWire(sql, wire("w-owner", {})));
  expect((await op(object, ana, "release.revise", body)).body.ok).toBe(true);
});
it("keeps cancellation available during Pause and retains only the empty head", async () => {
  const object = await seed();
  const input = staticInput();
  const { requestId } = input.siteDrop;
  const cardId = (await op(object, ana, "card.create", input)).body.data!["cardId"];
  expect((await op(object, ana, "pause.set", { paused: true })).body.ok).toBe(true);
  expect((await op(object, ana, "release.cancel", { requestId })).body.ok).toBe(true);
  const state = await (await call(object, ana, "/api/state")).json();
  expect(state).toMatchObject({ emptySites: expect.arrayContaining([cardId]) });
});

it("requires domain access before creating a Card and reports a later address conflict", async () => {
  const object = await seed(true);
  const input = staticInput("lunch.example.com");
  const guest = { verifier: "person", externalId: "guest@example.com" };
  await inDb(object, (sql) => {
    syncZoneCards(sql, ["example.com"]);
    putMember(sql, {
      id: "guest",
      kind: "leaf",
      verifier: "person",
      externalId: guest.externalId,
      body: { name: "Guest" },
    });
    putWire(sql, wire("guest-room", { targetId: "deployments", who: "guest" }));
  });
  expect((await op(object, guest, "card.create", input)).body.error?.code).toBe("refused");
  expect((await op(object, ana, "card.create", input)).body.ok).toBe(true);
  await inDb(object, (sql) =>
    putCard(
      sql,
      card("other-site", {
        roomId: "deployments",
        placeId: PLACE_EDGE_ID,
        capabilities: { workload: { driver: "site", hostname: "lunch.example.com" } },
      }),
    ),
  );
  const { requestId } = input.siteDrop;
  expect((await op(object, ana, "release.inspect", { requestId })).body.data).toMatchObject([
    { state: "changed" },
  ]);
  expect(
    (
      await op(object, ana, "release.revise", {
        requestId,
        siteDrop: { ...input.siteDrop, requestId: crypto.randomUUID() },
      })
    ).body.ok,
  ).toBe(false);
});

it("revises with passkey proof when the reviewed Room still matches", async () => {
  const object = await seed();
  await inDb(object, (sql) => putWire(sql, wire("w-owner", { needsPasskey: true })));
  const input = staticInput();
  const keyed = async (name: string, body: unknown) =>
    (
      await call(object, { ...ana, passkeyApp: true }, "/op/passkey/" + name, {
        method: "POST",
        body: JSON.stringify(body),
      })
    ).json();
  expect(await keyed("card.create", input)).toMatchObject({ ok: true });
  const body = {
    requestId: input.siteDrop.requestId,
    siteDrop: { ...input.siteDrop, requestId: crypto.randomUUID() },
  };
  expect((await op(object, ana, "release.revise", body)).body.error?.code).toBe("passkey");
  expect(await keyed("release.revise", body)).toMatchObject({ ok: true });
  expect(await keyed("release.inspect", { requestId: body.siteDrop.requestId })).toMatchObject({
    data: [{ state: "deploy" }],
  });
});

it("does not create an unusable drop with only card.create permission", async () => {
  const object = await seed();
  const guest = { verifier: "person", externalId: "guest@example.com" };
  await inDb(object, (sql) => {
    putMember(sql, {
      id: "guest",
      kind: "leaf",
      verifier: "person",
      externalId: guest.externalId,
      body: { name: "Guest" },
    });
    putWire(sql, wire("create-only", { targetId: "deployments", who: "guest", ops: ["card.create"] }));
  });
  const input = staticInput();
  expect((await op(object, guest, "card.create", input)).body.error?.code).toBe("refused");
  expect(await inDb(object, (sql) => sql.exec("SELECT 1 FROM site_drops").toArray())).toEqual([]);
});
