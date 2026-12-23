import { copiedRows } from "./copy.ts";
import { publishedPage } from "../src/v3/public-page.ts";
import { nextPage } from "../src/v3/kernel/public-pages.ts";
import { placeOf, publishSeed } from "./kernel.ts";
import { changeIdentity, identitySnapshot } from "../src/v3/db/identity-store.ts";
import { currentProjection, expiredForReconcile } from "../src/v3/kernel/external-projection.ts";
import { freshPasskeyPolicy } from "../src/v3/reconcile/plan.ts";
import { markCapabilityDesired, pendingCapabilitySync } from "../src/v3/db/store.ts";
import { migrateV3 } from "../src/v3/db/schema.ts";
import { gatewayRoutes, readRoutes } from "../src/v3/kernel/gateway-routes.ts";
import {
  placements,
  recordDeployment,
  teardownProblem,
  recoverServiceCalls,
} from "../src/v3/kernel/workload-placement.ts";
import { actionsPlugin } from "../src/v3/plugins/actions.ts";
import { editRegistry, structuredEdit } from "./structured-edit.ts";
import { mcpTools } from "../src/v3/kernel/mcp.ts";
import { groceriesTarget } from "./structured-target.ts";
import { Schema } from "effect";
import { clientGrants } from "../src/v3/kernel/client-grants.ts";
import { SIGNED_OUT_KEY, resolveContent } from "../src/v3/kernel/content.ts";
import { libraryUpload } from "../src/v3/kernel/library.ts";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { BY_CALL, HIDDEN_PLACE_ID, isMachineCard, workloadIngress, type JsonObject } from "@kitshn/core";
import {
  HISTORY_CATEGORIES,
  HISTORY_STATUSES,
  hasStatus,
  historySearch,
  inCategory,
  type HistoryResponse,
} from "@kitshn/core/history";
import {
  PENDING_ASKS_PER_CALLER,
  nextRetention,
  addMemberEdge,
  cfObjectsOfKind,
  getCfObject,
  getBlob,
  getAsk,
  getCard,
  valueKeys,
  getMember,
  getMeta,
  getPluginKv,
  getRoom,
  getValue,
  getWire,
  membersOf,
  putCard,
  putJob,
  putMember,
  putBlob,
  putMeta,
  putPluginKv,
  putRoom,
  putWire,
  TOKEN_WAITS_KEY,
  type Job,
  type Json,
  deleteWire,
  type Wire,
} from "../src/v3/db/store.ts";
import {
  askBinding,
  AUTO_SETS,
  DEFAULT_HANDLER_TIMEOUT_MS,
  MAX_SUBSCRIPTIONS_PER_MEMBER,
  DEPLOY_SET_ID,
  DEPLOY_SET_NAME,
  INTENT_HEADER,
  KITSHN_ROOM_ID,
  PRIVATE_ROOM_ID,
  buildGraph,
  checkK105,
  compileAccess,
  opNames,
  recoverCommand,
  validateGraph,
  type AskId,
  type CardId,
  type MemberId,
} from "@kitshn/core";
import { seedDemoV3, DEMO_OWNER_EMAIL } from "../src/v3/demo/seed.ts";
import { fingerprintOf, newMachineKey, openJoin } from "@kitshn/core/machine";
import { findLeaf, loadGraph } from "../src/v3/kernel/graph.ts";
import { trackSql } from "../src/v3/db/cost.ts";
import { history } from "../src/v3/kernel/history.ts";
import { hiddenFrom } from "../src/v3/kernel/hidden-machines.ts";
import * as store from "../src/v3/db/store.ts";
import { generateVapidJwk, vapidKey } from "../src/v3/kernel/push.ts";
import {
  decodeSpec,
  recordAnswer,
  requirementsText,
  reviewKey,
  type AskView,
} from "../src/v3/kernel/asks.ts";
import { ASK_DURATION_HEADER, INPUT_HEADER, TAB_TAG } from "../src/v3/kernel/do.ts";
import { DAEMON_EXPOSURES_KIND } from "../src/v3/kernel/connect.ts";
import { MAX_ASK_REFERENCES, nextReceiptSweep, sweepReceipts } from "../src/v3/kernel/commands.ts";
import {
  createAsk,
  gate,
  spendApproval,
  NO_ASK_HINT,
  machineZoneRefusal,
  runOp,
  type Caller,
} from "../src/v3/kernel/op.ts";
import { EventEngine } from "../src/v3/kernel/pubsub.ts";
import { NEEDS_ASK } from "../src/v3/kernel/event-ops.ts";
import { approvedWireProblem } from "../src/v3/kernel/suggest.ts";
import { reconcileCloudflare } from "../src/v3/kernel/cloudflare.ts";
import { lanCardsOf } from "../src/v3/reconcile/plan.ts";
import { observeSiteRoutes, pendingSiteRoutes, routeEvidence } from "../src/v3/kernel/release-store.ts";
import { filesPlugin } from "../src/v3/plugins/files.ts";
import { sqlCards } from "../src/v3/plugins/sql.ts";
import { createRegistry } from "../src/v3/plugins/registry.ts";
import { cleanJoins } from "../src/v3/kernel/join.ts";
import { claimedHostnames, daemonTunnels } from "../src/v3/kernel/hosts.ts";
import { seesCard } from "../src/v3/kernel/stats.ts";
import { syncZoneCards, zoneClaimRefusal } from "../src/v3/kernel/zones.ts";
import { sqlCfObjectStore } from "../src/v3/reconcile/client.ts";
import { mcpAccessReconciler } from "../src/v3/reconcile/mcp-oauth.ts";
import { CfApiError, type CfApiClient } from "../src/v3/reconcile/engine.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import { CF_KINDS } from "../src/v3/reconcile/plan.ts";
import {
  MACHINE_OFFLINE_GRACE_MS,
  OFFLINE_SINCE_KEY,
  VAPID_META_KEY,
  writeDevices,
  type PushDevice,
} from "../src/v3/kernel/parity.ts";
import { SITE_META_KIND, faviconBlobId } from "../src/v3/kernel/site-meta.ts";
import { sqlAllowedRuns } from "../src/v3/plugins/sql.ts";
import type { V3State } from "../src/v3/kernel/state.ts";
import type { Diagnostics, PluginsList, StateSummary } from "../src/v3/shared/reads.ts";
import { askBindingKey } from "../src/v3/kernel/secrets.ts";
import worker, {
  TEST_IDENTITY_HEADER,
  TEST_MASTER_KEY,
  TEST_OBJECT_HEADER,
  ownPages,
  testRelease,
  type FakeAccount,
  type FakeSites,
  type TestEnv,
} from "./v3-kernel-worker.ts";
import { card as fixture, legacyCard, legacyOpInput, withCapability } from "../src/v3/db/testkit.ts";
import type { WebhookFact } from "../src/v3/plugins/github-webhook.ts";

/** WP2.1 and WP2.4: the v3 kernel through the Worker, in a real SQLite Durable Object, with plugins on fakes. */

const testEnv = env as unknown as TestEnv;
const HOUR = 60 * 60 * 1000;

const people = {
  ana: { verifier: "person", externalId: "ana@example.com" },
  bob: { verifier: "person", externalId: "bob@example.com" },
  agent: { verifier: "token", externalId: "agent.access" },
  ci: { verifier: "repo", externalId: "example/app" },
  stranger: { verifier: "person", externalId: "eve@example.com" },
} as const;
type Identity = {
  verifier: string;
  externalId: string;
  preview?: boolean;
  oidcPr?: number | null;
  oidcHeadRef?: string | null;
  oidcRepoId?: string;
  oidcRunId?: string;
  oidcActor?: string;
  oidcActorId?: string;
  oidcEvent?: string;
  oidcOwner?: string;
  oidcRef?: string;
  issuedAt?: number;
};
type Who = keyof typeof people | Identity;
const identityOf = (who: Who): Identity => (typeof who === "string" ? people[who] : who);

const wire = (id: string, fields: Partial<Wire>): Wire => ({
  id,
  targetKind: "room",
  targetId: "team",
  who: "ana",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});

/**
 * A fresh map: ana owns the top Room `kitshn` and controls `team`; the agent controls `team` after ana answers; the ci repo controls
 * `team`; bob controls `lab` with a passkey. `team` holds the file `app` (exposed at app.example.com), the secret store
 * `vault` and the Worker `worker`; `lab` holds the file `site`.
 */
async function seed() {
  const name = crypto.randomUUID();
  await runInDurableObject(testEnv.KITSHN_V3.getByName(name), (_, state) => {
    const sql = state.storage.sql;
    for (const id of ["owner", "team", "lab"]) putRoom(sql, { id, parentRoomId: null, name: id });
    const file = (id: string, roomId: string, hostname: string | null) =>
      putCard(
        sql,
        legacyCard({
          id,
          kind: "file",
          placeId: null,
          roomId,
          body: { hostname, name: `${id}.txt` },
        }),
      );
    file("app", "team", "app.example.com");
    file("site", "lab", null);
    putCard(
      sql,
      legacyCard({
        id: "vault",
        kind: "secret-store",
        placeId: null,
        roomId: "team",
        body: {},
      }),
    );
    putCard(
      sql,
      legacyCard({
        id: "worker",
        kind: "cf-app",
        placeId: null,
        roomId: "team",
        body: { script: "worker", hostnames: [] },
      }),
    );
    for (const [id, { verifier, externalId }] of Object.entries(people))
      putMember(sql, { id, kind: "leaf", verifier, externalId, body: { name: id } });
    putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID }));
    putWire(sql, wire("w-team", {}));
    putWire(sql, wire("w-agent", { who: "agent", asks: "ana" }));
    putWire(sql, wire("w-ci", { who: "ci" }));
    putWire(sql, wire("w-lab", { targetId: "lab", who: "bob", needsPasskey: true }));
    return publishSeed(state);
  });
  return name;
}

const stub = (object: string) => testEnv.KITSHN_V3.getByName(object);

const request = (object: string, who: Who, path: string, init: RequestInit = {}, passkeyApp = false) =>
  worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      ...init,
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...identityOf(who), passkeyApp }),
        ...Object.fromEntries(new Headers(init.headers)),
      },
    }),
    testEnv,
  );

interface OpAnswer {
  continuation?: string;
  ok: boolean;
  data?: Record<string, unknown>;
  askId?: string;
  error?: { code: string; message: string };
}

async function op(
  object: string,
  who: Who,
  name: string,
  input: unknown,
  route: { passkeyRoute?: boolean; passkeyApp?: boolean } = {},
) {
  const path = `/op/${route.passkeyRoute ? "passkey/" : ""}${name}`;
  const response = await request(
    object,
    who,
    path,
    { method: "POST", body: JSON.stringify(legacyOpInput(name, input)) },
    route.passkeyApp,
  );
  return { status: response.status, body: (await response.json()) as OpAnswer };
}

const inDb = <R>(object: string, body: (sql: SqlStorage) => R) =>
  runInDurableObject(stub(object), (_, state) => body(state.storage.sql));

/** `card.set_capability` of the workload of a card, with these keys set in its current config. */
async function setConfig(object: string, who: Who, cardId: string, patch: Record<string, unknown>) {
  const current = await inDb(object, (sql) => getCard(sql, cardId)?.capabilities.workload?.config ?? {});
  return op(object, who, "card.set_capability", {
    cardId,
    capability: "workload",
    config: { ...current, ...patch },
  });
}

/** The capabilities of a card, each as its config. */
const configsOf = (object: string, cardId: string) =>
  inDb(object, (sql) => {
    const card = getCard(sql, cardId);
    return card === null
      ? null
      : Object.fromEntries(Object.entries(card.capabilities).map(([key, each]) => [key, each!.config]));
  });

/** Writes a cached site metadata row and favicon for a card, as `GET /api/cards/<cardId>/meta` leaves them. */
const putSiteCache = (object: string, cardId: string) =>
  inDb(object, (sql) => {
    putPluginKv(sql, SITE_META_KIND, cardId, new TextEncoder().encode("{}").buffer as ArrayBuffer);
    putBlob(sql, {
      id: faviconBlobId(cardId as never),
      contentType: "image/png",
      bytes: new Uint8Array([1]).buffer as ArrayBuffer,
    });
  });
const siteCache = (object: string, cardId: string) =>
  inDb(object, (sql) => [
    getPluginKv(sql, SITE_META_KIND, cardId),
    getBlob(sql, faviconBlobId(cardId as never)),
  ]);

const account = <R>(object: string, body: (fake: FakeAccount) => R) =>
  runInDurableObject(stub(object), (instance) => body(instance.account));

/** A request to a public join route: no verified caller. */
async function publicJoin(object: string, path: string, body: unknown, method = "POST") {
  const response = await worker.fetch(
    new Request(`https://kit.example.com${path}`, {
      method,
      headers: { [TEST_OBJECT_HEADER]: object },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    }),
    testEnv,
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/**
 * Moves the end of every join code of the object into the past. The alarm of the last write drops codes that
 * ended, so it finishes first.
 */
const expireRecords = async (object: string, kind: "join") => {
  await until(async () => ((await alarmAt(object)) ?? 0) > Date.now() + 60_000);
  await inDb(object, (sql) => {
    for (const row of sql.exec<{ scope_key: string; blob: ArrayBuffer }>(
      "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
      kind,
    )) {
      const record = JSON.parse(new TextDecoder().decode(row.blob)) as Record<string, unknown>;
      sql.exec(
        "UPDATE plugin_kv SET blob = ? WHERE plugin_kind = ? AND scope_key = ?",
        new TextEncoder().encode(JSON.stringify({ ...record, expiresAt: 1 })),
        kind,
        row.scope_key,
      );
    }
  });
};

/** A new view Wire for bob on `team` that ends at `endsAt`. */
const timedWire = (endsAt: number) => ({
  wireId: null,
  targetKind: "room",
  targetId: "team",
  who: "bob",
  level: "view",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt,
});

/** The `wire.set` input that lets everyone view the card `cardId`: a full-level `view` Wire of `everyone`. */
const share = (cardId: string) => ({
  wireId: null,
  targetKind: "card",
  targetId: cardId,
  who: "everyone",
  level: "view",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
});

/** Waits until `check` holds, polling an explicit signal rather than sleeping a fixed time. */
async function until(check: () => boolean | Promise<boolean>) {
  for (let tries = 0; tries < 100 && !(await check()); tries++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(await check()).toBe(true);
}

const alarmAt = (object: string) => runInDurableObject(stub(object), (_, state) => state.storage.getAlarm());

/** The Cloudflare calls that the object made since the last `take`, as labels such as `put access_app`. */
const cfTake = (object: string) => runInDurableObject(stub(object), (instance) => instance.cf.take());
const cfCalls = (object: string) =>
  runInDurableObject(stub(object), (instance) => instance.cf.calls.map((call) => call.op));

/** Waits until the alarm ran every reconciler run that the writes asked for. */
const receiptAlarm = (object: string) => inDb(object, (sql) => nextReceiptSweep(sql, Date.now()));
const maintenanceAlarm = (object: string) =>
  inDb(object, (sql) =>
    Math.min(
      nextRetention(sql, Date.now()),
      nextReceiptSweep(sql, Date.now()) ?? Infinity,
      nextPage(sql) ?? Infinity,
    ),
  );
const settled = (object: string) =>
  until(async () => (await alarmAt(object)) === (await maintenanceAlarm(object)));

describe("recovering a command", () => {
  const send = async (object: string, who: Who, name: string, input: unknown, id = "one") =>
    (await (
      await request(object, who, "/op/" + name, {
        method: "POST",
        body: JSON.stringify(input),
        headers: { "x-kitshn-request-id": id },
      })
    ).json()) as OpAnswer;
  it("records one result for concurrent retries, hides inputs, and isolates callers", async () => {
    const object = await seed();
    const input = { name: "private label", parentRoomId: "team" };
    const create = () => send(object, "ana", "room.create", input);
    const [first, second] = await Promise.all([create(), create()]);
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    expect(await send(object, "ana", "room.create", { parentRoomId: "team", name: input.name })).toEqual(
      first,
    );
    const status = await op(object, "ana", "command.status", { requestId: "one" });
    expect(status.body.data).toMatchObject({ op: "room.create", outcome: "confirmed", result: first.data });
    expect((await op(object, "agent", "command.status", { requestId: "one" })).status).toBe(404);
    const receipt = await inDb(object, (sql) => sql.exec("SELECT * FROM command_receipts").one());
    expect(JSON.stringify(receipt)).not.toContain(input.name);
    expect((await send(object, "ana", "room.create", { ...input, name: "different" })).error?.code).toBe(
      "invalid",
    );
    expect((await send(object, "ana", "pause.set", { paused: true })).error?.code).toBe("invalid");
    const sweepAt = await receiptAlarm(object);
    expect(sweepAt).toBeGreaterThan(Date.now());
    await inDb(object, (sql) => {
      expect(sweepReceipts(sql, Date.now())).toBe(0);
      sweepReceipts(sql, sweepAt!);
      expect(nextReceiptSweep(sql, sweepAt!)).toBeNull();
    });
  });
  it("rolls the change back when the receipt cannot commit and retries after the target is gone", async () => {
    const object = await seed();
    const remove = () => send(object, "ana", "card.delete", { cardId: "app" });
    await inDb(object, (sql) =>
      sql.exec(
        "CREATE TRIGGER fail_receipt BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT, 'test interruption'); END",
      ),
    );
    expect((await remove()).ok).toBe(false);
    await inDb(object, (sql) => {
      expect(getCard(sql, "app")).not.toBeNull();
      sql.exec("DROP TRIGGER fail_receipt");
    });
    const first = await remove();
    expect(first.ok).toBe(true);
    expect(await remove()).toEqual(first);
    expect(await inDb(object, (sql) => getCard(sql, "app"))).toBeNull();
  });
  const input = { cardId: "app", notes: "private test input" };
  const submit = (object: string, id = "one") => send(object, "agent", "card.set_data", input, id);
  const lookup = (object: string, requestId = "one") =>
    send(object, "agent", "command.status", { requestId });
  const answer = (object: string, askId: string | undefined, duration = "once") =>
    send(object, "ana", "ask.answer", {
      askId,
      answer: "approve",
      duration,
      targetScope: "card",
      opScope: "op",
    });

  it("keeps two reviewed grants independent across lost replies, refusal and concurrent retries", async () => {
    const object = await seed();
    const change = (cardId: string) => ({ ...share(cardId), who: "bob", level: "use" });
    const preview = (cardId: string) =>
      op(object, "agent", "state.access", {
        _passive: true,
        call: { op: "wire.set", input: change(cardId) },
      });
    const impacts = new Map<string, unknown>();
    const write = (cardId: string) =>
      send(
        object,
        "agent",
        "wire.set",
        {
          reviewedWire: { viewerId: "agent", expectedWire: null, impactId: impacts.get(cardId) },
          input: change(cardId),
        },
        cardId,
      );
    const read = (cardId: string) => op(object, "ana", "state.access", { _passive: true, cardId });
    expect((await preview("app")).body.data).toMatchObject({ kind: "unavailable", partial: true });
    // A visible approver on another Wire is a known Member even with a partial map.
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("visible-recipient", { who: "agent", level: "view", asks: "bob", ops: ["state.read"] }),
      ),
    );
    for (const id of ["app", "worker"]) {
      const review = (await preview(id)).body;
      impacts.set(id, review.data?.impactId);
      expect(review).toMatchObject({
        ok: true,
        data: { kind: "approval", caller: "agent", partial: true },
      });
      expect((await read(id)).body.data?.wires).toEqual([]);
      await write(id);
    }
    const first = (await lookup(object, "app")).data?.askId;
    const second = (await lookup(object, "worker")).data?.askId;
    expect(typeof first).toBe("string");
    expect(typeof second).toBe("string");
    expect(second).not.toBe(first);
    expect((await op(object, "ana", "ask.answer", { askId: second, answer: "deny" })).body.ok).toBe(true);
    await answer(object, String(first));
    expect((await send(object, "ana", "command.status", { requestId: "one" })).data).toMatchObject({
      op: "ask.answer",
      outcome: "confirmed",
    });
    await preview("app");
    expect((await read("app")).body.data?.wires).toEqual([]);
    const [a, b] = await Promise.all([write("app"), write("app")]);
    expect(a.ok).toBe(true);
    expect(b).toEqual(a);
    expect((await lookup(object, "app")).data).toMatchObject({ outcome: "confirmed", result: a.data });
    expect((await write("worker")).ok).toBe(false);
    expect((await read("app")).body.data?.wires).toMatchObject([
      { who: "bob", level: "use", id: a.data?.wireId },
    ]);
    expect((await read("worker")).body.data?.wires).toEqual([]);
  });

  it("joins concurrent calls, resumes once and prefers the requester's own receipt", async () => {
    const object = await seed();
    const [a, b] = await Promise.all([submit(object), submit(object)]);
    expect(a.askId).toBeTruthy();
    expect(b).toEqual(a);
    expect(await recoverCommand("card.set_data", "one", () => lookup(object))).toEqual(a);
    expect(typeof (await recoverCommand("room.create", "one", () => lookup(object)))).toBe("string");
    expect(await submit(object, "alias")).toEqual(a);
    expect((await answer(object, a.askId)).ok).toBe(true);
    expect((await lookup(object)).data).toMatchObject({ outcome: "ask", askId: a.askId });
    const [first, second] = await Promise.all([submit(object), submit(object)]);
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    expect((await lookup(object)).data).toMatchObject({ outcome: "confirmed", result: first.data });
    expect((await submit(object, "alias")).error?.code).toBe("refused");
    expect((await lookup(object, "alias")).data).toMatchObject({ outcome: "ask", askId: a.askId });
    expect(await inDb(object, (sql) => sql.exec("SELECT count(*) n FROM asks").one().n)).toBe(1);
  });
  it("rejects changed inputs and directly authorized operations racing for the same id", async () => {
    const object = await seed();
    const outcomes = await Promise.all([
      submit(object),
      send(object, "agent", "card.set_data", { ...input, notes: "other" }),
    ]);
    expect(outcomes.filter((r) => r.askId)).toHaveLength(1);
    expect(outcomes.filter((r) => r.error?.code === "invalid")).toHaveLength(1);
    expect(
      (await send(object, "agent", "ask.cancel", { askId: outcomes.find((r) => r.askId)?.askId })).error
        ?.code,
    ).toBe("invalid");
    expect(
      await inDb(object, (sql) => sql.exec("SELECT count(*) n FROM asks WHERE state='pending'").one().n),
    ).toBe(1);
  });
  for (const decision of ["denied", "expired", "timed", "drifted"])
    it("stops at the original Ask when " + decision, async () => {
      const object = await seed();
      const { askId } = await submit(object);
      if (decision === "denied")
        expect((await op(object, "ana", "ask.answer", { askId, answer: "deny" })).body.ok).toBe(true);
      if (decision === "expired") await inDb(object, (sql) => sql.exec("UPDATE asks SET expires_at=0"));
      if (decision === "timed") expect((await answer(object, askId, "1h")).ok).toBe(true);
      if (decision === "drifted")
        expect((await op(object, "ana", "card.set_data", { ...input, notes: "changed" })).body.ok).toBe(true);
      expect((await submit(object)).error?.code).toBe("refused");
      expect((await lookup(object)).data).toMatchObject({ outcome: "ask", askId });
      expect(await inDb(object, (sql) => sql.exec("SELECT count(*) n FROM asks").one().n)).toBe(1);
    });
  it("bounds aliases without evicting the first binding or exposing raw ids", async () => {
    const object = await seed();
    const original = await submit(object, "sensitive-id");
    for (let i = 1; i < MAX_ASK_REFERENCES; i++) expect(await submit(object, "alias-" + i)).toEqual(original);
    expect(await submit(object, "overflow")).toEqual({ ...original, requestRecovery: "unavailable" });
    expect((await lookup(object, "overflow")).error?.code).toBe("not-found");
    expect(await submit(object, "sensitive-id")).toEqual(original);
    expect((await lookup(object, "sensitive-id")).data?.askId).toBe(original.askId);
    const stored = await inDb(object, (sql) =>
      ["asks", "command_receipts"].flatMap((table) => sql.exec("SELECT * FROM " + table).toArray()),
    );
    expect(JSON.stringify(stored)).not.toContain("sensitive-id");
    const sweepAt = await receiptAlarm(object);
    await inDb(object, (sql) => {
      sweepReceipts(sql, sweepAt!);
    });
    expect((await lookup(object, "sensitive-id")).error?.code).toBe("not-found");
  });
  it("recovers a plugin Ask and then its committed dispatch without replaying private output", async () => {
    const object = await seed();
    const remove = () => send(object, "agent", "files.delete", { cardId: "app", path: null });
    const { askId } = await remove();
    expect(askId).toBeTruthy();
    expect((await lookup(object)).data).toEqual({ outcome: "ask", op: "files.delete", askId });
    expect((await answer(object, askId)).ok).toBe(true);
    const results = await Promise.all([remove(), remove()]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => result.error?.code === "refused")).toHaveLength(1);
    expect((await lookup(object)).data).toMatchObject({ outcome: "committed", result: null });
  });
  it("does not associate streamed bytes with metadata alone", async () => {
    const object = await seed();
    const response = await request(object, "agent", "/op/files.publish", {
      method: "POST",
      body: "hello",
      headers: {
        "x-kitshn-request-id": "one",
        [INPUT_HEADER]: JSON.stringify({ cardId: "app", path: null, contentType: "text/plain" }),
      },
    });
    // The upload policy can refuse outright or return an Ask. Neither binds streamed bytes.
    expect([202, 403]).toContain(response.status);
    expect((await lookup(object)).error?.code).toBe("not-found");
  });
  it("does not associate private reads or join codes", async () => {
    const object = await seed();
    expect(await send(object, "agent", "machine.join", { roomId: "team" })).toMatchObject({
      askId: expect.any(String),
      requestRecovery: "unavailable",
    });
    expect(
      (await send(object, "agent", "secrets.read", { cardId: "vault", key: "TOKEN" })).askId,
    ).toBeTruthy();
    expect((await lookup(object)).error?.code).toBe("not-found");
    expect(await receiptAlarm(object)).toBeNull();
  });
  it("rolls back an Ask if its association fails and skips unsupplied request ids", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      sql.exec(
        "CREATE TRIGGER fail_link BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT, 'test interruption'); END",
      ),
    );
    expect((await submit(object)).error).toBeDefined();
    expect(await inDb(object, (sql) => sql.exec("SELECT count(*) n FROM asks").one().n)).toBe(0);
    const asked = await op(object, "agent", "card.set_data", input);
    expect(asked.status).toBe(202);
    expect(asked.body).not.toHaveProperty("requestRecovery");
    expect(await receiptAlarm(object)).toBeNull();
  });
  it("recovers a lost Ask reply only for the requester and schedules cleanup", async () => {
    const object = await seed();
    const input = { cardId: "app", notes: "x" };
    expect((await send(object, "bob", "card.set_data", input)).ok).toBe(false);
    expect((await send(object, "agent", "card.set_data", input)).askId).toBeTruthy();
    expect((await send(object, "ana", "command.status", { requestId: "one" })).ok).toBe(false);
    expect((await send(object, "agent", "command.status", { requestId: "one" })).data).toMatchObject({
      outcome: "ask",
      op: "card.set_data",
      askId: expect.any(String),
    });
    expect(await receiptAlarm(object)).toBeGreaterThan(Date.now());
    expect(await alarmAt(object)).toBe(await maintenanceAlarm(object));
  });
});

describe("/op: Run, Ask, Refuse", () => {
  it("runs an op that a Wire covers and records the change", async () => {
    const object = await seed();
    const { status, body } = await op(object, "ana", "card.set_data", { cardId: "app", notes: "x" });
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true, data: { changeId: expect.any(String) } });
    expect((await inDb(object, (sql) => getCard(sql, "app")))?.notes).toBe("x");
  });

  it("refuses a caller without a Wire, an unknown identity, an unknown op and a bad input", async () => {
    const object = await seed();
    expect((await op(object, "bob", "card.set_data", { cardId: "app", notes: "x" })).body.error?.code).toBe(
      "refused",
    );
    await inDb(object, (sql) => sql.exec("DELETE FROM members WHERE id = 'stranger'"));
    expect((await op(object, "stranger", "card.set_data", {})).status).toBe(403);
    expect((await op(object, "ana", "card.nope", {})).status).toBe(404);
    expect((await op(object, "ana", "card.set_data", { cardId: "app" })).body.error?.code).toBe("invalid");
    expect((await op(object, "ana", "card.set_data", { cardId: "gone", notes: "x" })).body.error?.code).toBe(
      "not-found",
    );
  });

  it("counts a passkey only on /op/passkey/* through the passkey app (K-1723)", async () => {
    const object = await seed();
    const input = { cardId: "site", notes: "x" };
    // The passkey app's session on the plain route still has no passkey.
    const plain = await op(object, "bob", "card.set_data", input, { passkeyApp: true });
    expect(plain.body.error?.code).toBe("passkey");
    const notApp = await op(object, "bob", "card.set_data", input, { passkeyRoute: true });
    expect([notApp.status, notApp.body.error?.code]).toEqual([403, "passkey"]);
    const passkey = await op(object, "bob", "card.set_data", input, {
      passkeyRoute: true,
      passkeyApp: true,
    });
    expect(passkey.body.ok).toBe(true);
  });

  it("rolls back a Wire edit that locks the owner out (K-105)", async () => {
    const object = await seed();
    const timed = await op(object, "ana", "wire.set", {
      ...timedWire(Date.now() + HOUR),
      wireId: "w-owner",
      targetKind: "room",
      targetId: KITSHN_ROOM_ID,
      who: "ana",
      level: "control",
    });
    expect([timed.status, timed.body.error?.code]).toEqual([409, "k105"]);
    expect((await op(object, "ana", "wire.delete", { wireId: "w-owner" })).body.error?.code).toBe("k105");
    expect(await inDb(object, (sql) => getWire(sql, "w-owner"))).toMatchObject({ endsAt: null });
  });

  it("keeps the approval step in the passive HTTP response before and after caller proof", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("ask-key", { who: "bob", needsPasskey: true, asks: "ana", ops: ["wire.set"] })),
    );
    const input = {
      _passive: true,
      call: { op: "wire.set", input: { ...share("app"), who: "bob", level: "use" } },
    };
    const approval = { kind: "approval", approverId: "ana", oneUse: true, approverNeedsPasskey: false };
    const plain = await op(object, "bob", "state.access", input);
    expect(plain.body).toMatchObject({
      ok: true,
      data: {
        caller: "bob",
        kind: "caller-proof",
        afterProof: approval,
        proposed: input.call.input,
        pendingProposals: [],
      },
    });
    const proved = await op(object, "bob", "state.access", input, { passkeyRoute: true, passkeyApp: true });
    expect(proved.body).toMatchObject({
      ok: true,
      data: { ...approval, caller: "bob", pendingProposals: [] },
    });
    expect(
      (await op(object, "ana", "state.access", { _passive: true, cardId: "app" })).body.data?.wires,
    ).toEqual([]);
  });

  it("binds Room sharing to visible descendants and preserves inherited access after direct removal", async () => {
    const object = await seed();
    const input = { ...share("team"), targetKind: "room", who: "bob" };
    const preview = async () =>
      (await op(object, "ana", "state.access", { _passive: true, call: { op: "wire.set", input } })).body
        .data;
    const first = await preview();
    const commit = (impactId: unknown) =>
      op(object, "ana", "wire.set", {
        input,
        reviewedWire: { viewerId: "ana", expectedWire: null, impactId },
      });
    expect(first?.impactId).toEqual(expect.any(String));
    await inDb(object, (sql) => putRoom(sql, { id: "new-folder", name: "Incoming", parentRoomId: "team" }));
    expect((await commit(first?.impactId)).body.error?.code).toBe("invalid");
    const second = await preview();
    expect((await commit(second?.impactId)).body.ok).toBe(true);
    expect((await commit(second?.impactId)).body.ok).toBe(false);
    const direct = await op(object, "ana", "wire.set", {
      ...share("app"),
      who: "bob",
      endsAt: Date.now() + HOUR,
    });
    const wireId = direct.body.data?.wireId;
    const call = { op: "wire.delete", input: { wireId } };
    const review = (await op(object, "ana", "state.access", { _passive: true, call })).body.data;
    expect(
      (
        await op(object, "ana", call.op, {
          input: call.input,
          reviewedWire: { viewerId: "ana", expectedWire: review?.previous, impactId: review?.impactId },
        })
      ).body.ok,
    ).toBe(true);
    const lookup = (await op(object, "bob", "state.access", { _passive: true, cardId: "app" })).body.data;
    expect(lookup).toMatchObject({
      partial: true,
      wires: [],
      grants: [{ leafId: "bob", inherited: true, endsAt: null }],
    });
  });

  it("checks the reviewed Wire and viewer again before editing or revoking", async () => {
    const object = await seed();
    const created = await op(object, "ana", "wire.set", share("app"));
    const wireId = String(created.body.data?.wireId);
    const expectedWire = await inDb(object, (sql) => getWire(sql, wireId));
    const edit = { ...share("app"), wireId, endsAt: Date.now() + 600000 };
    const review = { viewerId: "ana", expectedWire };
    const revoke = { reviewedWire: review, input: { wireId } };
    expect(
      (await op(object, "ana", "wire.delete", { ...revoke, reviewedWire: { ...review, viewerId: "other" } }))
        .body.ok,
    ).toBe(false);
    expect((await op(object, "ana", "wire.set", { reviewedWire: review, input: edit })).body.ok).toBe(true);
    expect(
      (await op(object, "ana", "wire.set", { reviewedWire: review, input: { ...edit, endsAt: null } })).body
        .error?.code,
    ).toBe("invalid");
    expect((await op(object, "ana", "wire.delete", revoke)).body.error?.code).toBe("invalid");
    const updated = await inDb(object, (sql) => getWire(sql, wireId));
    expect(updated?.endsAt).toBe(edit.endsAt);
    expect(
      (
        await op(object, "ana", "wire.delete", {
          ...revoke,
          reviewedWire: { ...review, expectedWire: updated },
        })
      ).body.ok,
    ).toBe(true);
    expect(await inDb(object, (sql) => getWire(sql, wireId))).toBeNull();
  });

  it("stops ops that raise access during a pause and lets lowering ones run (K-1504)", async () => {
    const object = await seed();
    expect((await op(object, "ana", "pause.set", { paused: true })).body).toEqual({
      ok: true,
      data: { paused: true },
    });
    const raise = await op(object, "ana", "card.set_data", { cardId: "app", notes: "x" });
    expect([raise.status, raise.body.error?.code]).toEqual([423, "paused"]);
    expect((await op(object, "ana", "wire.delete", { wireId: "w-agent" })).body.ok).toBe(true);
    expect((await op(object, "ana", "pause.set", { paused: false })).body.ok).toBe(true);
    expect((await op(object, "ana", "card.set_data", { cardId: "app", notes: "x" })).body.ok).toBe(true);
  });

  for (const lockdown of [false, true])
    it(`lets a caller close a leaking card during a ${lockdown ? "lockdown" : "pause"}, and nothing more (K-1504)`, async () => {
      const object = await seed();
      const shared = await op(object, "ana", "wire.set", share("app"));
      const shareId = String(shared.body.data?.wireId);
      await runInDurableObject(stub(object), (instance) =>
        instance.bucket.objects.set("files/app/app.txt", { text: "leak", contentType: "text/plain" }),
      );
      expect((await op(object, "ana", "pause.set", { paused: true, lockdown })).body.ok).toBe(true);

      // Ops that raise access or change a workload wait for Resume.
      const paused = async (who: Who, name: string, input: unknown) => {
        const answer = await op(object, who, name, input);
        expect([answer.status, answer.body.error?.code], name).toEqual([423, "paused"]);
      };
      await paused("ana", "wire.set", share("vault"));
      await paused("ana", "card.move", { cardId: "app", toRoomId: "lab" });
      await paused("ana", "cf-app.deploy", {
        cardId: "worker",
        module: "export default {}",
        compatibilityDate: "2026-10-20",
      });
      // The rule still applies: bob has no Wire on `team`, and the agent would need a new Ask.
      const refused = await op(object, "bob", "files.delete", { cardId: "app", path: null });
      expect([refused.status, refused.body.error?.code]).toEqual([403, "refused"]);
      await paused("agent", "cf-app.teardown", { cardId: "worker" });
      await paused("agent", "card.set_data", { cardId: "app", notes: "y" });

      // Ops that only take access away run.
      expect((await op(object, "ana", "wire.delete", { wireId: shareId })).body.ok).toBe(true);
      expect((await op(object, "ana", "files.delete", { cardId: "app", path: null })).body.ok).toBe(true);
      expect((await op(object, "ana", "cf-app.teardown", { cardId: "worker" })).body.ok).toBe(true);
      expect(
        (await op(object, "ana", "card.move", { cardId: "vault", toRoomId: PRIVATE_ROOM_ID })).body.ok,
      ).toBe(true);
      expect(await inDb(object, (sql) => getWire(sql, shareId))).toBeNull();
      expect(await inDb(object, (sql) => getCard(sql, "vault")?.roomId)).toBe(PRIVATE_ROOM_ID);
      expect(
        await runInDurableObject(stub(object), (instance) =>
          instance.bucket.objects.has("files/app/app.txt"),
        ),
      ).toBe(false);
      expect(await inDb(object, (sql) => sql.exec("SELECT kind, state FROM jobs").toArray())).toEqual([
        { kind: "teardown", state: "succeeded" },
      ]);
    });
});

describe("Asks", () => {
  const once = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  const prepareMove = async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("lab-ask", { who: "agent", asks: "ana", targetId: "lab" })),
    );
    const input = { cardId: "app", toRoomId: "lab" };
    const askId = (await op(object, "agent", "card.move", input)).body.askId!;
    return { object, input, askId };
  };
  it("binds a create-and-move approval to every card and spends it once", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("agent-create", { who: "agent", targetId: KITSHN_ROOM_ID, asks: "ana" })),
    );
    const attempt = () =>
      runInDurableObject(stub(object), (_, state) => {
        const { storage } = state;
        const graph = loadGraph(storage.sql);
        const caller = {
          memberId: "agent" as MemberId,
          passkey: false,
          preview: false,
          ask: NO_ASK_HINT,
          plugin: null,
        };
        const call = {
          op: "organize.createRoomAndMove",
          text: "Create a Room and move app and vault",
          hash: "exact command",
          requirements: [
            { targetKind: "room", targetId: KITSHN_ROOM_ID, level: "control", op: "room.create" },
            ...["app", "vault"].map(
              (id) =>
                ({ targetKind: "card", targetId: id as CardId, level: "control", op: "card.move" }) as const,
            ),
          ],
          after: { undo: "history", access: "graph" },
          inputs: () => [],
        } as const;
        const now = Date.now();
        const gated = gate(storage, graph, caller, call, false, now);
        if (gated.kind === "ask") return gated.outcome.result;
        if (!gated.approval) throw new Error("Missing approval");
        storage.transactionSync(() => spendApproval(storage.sql, gated.approval!.id as AskId, now));
        return { ok: true };
      });
    const { askId } = (await attempt()) as { askId: AskId };
    expect((await op(object, "ana", "ask.read", { askId })).body.data?.effects).toEqual(
      expect.arrayContaining([expect.stringContaining("Move app"), expect.stringContaining("Move vault")]),
    );
    expect(
      (await op(object, "ana", "ask.answer", { ...once, askId, duration: "1h" })).body.error?.message,
    ).toContain("one-time");
    expect((await op(object, "ana", "ask.answer", { ...once, askId })).body.ok).toBe(true);
    expect(await attempt()).toEqual({ ok: true });
    expect(await attempt()).toMatchObject({ ok: false, askId: expect.not.stringMatching(askId) });
  });
  it("refuses a partial revoke when the approver has lost control of one target", async () => {
    const { object, askId } = await prepareMove();
    const approved = await op(object, "ana", "ask.answer", { ...once, askId, duration: "1h" });
    const { wireIds } = approved.body.data!.grants as { wireIds: string[] };
    await inDb(object, (sql) => deleteWire(sql, "w-owner"));
    expect((await op(object, "ana", "ask.answer", { askId, answer: "revoke" })).status).toBe(403);
    expect(await inDb(object, (sql) => wireIds.map((id) => getWire(sql, id)?.id))).toEqual(wireIds);
  });
  it("keeps a membership approval valid across signed thread title updates", async () => {
    const object = await seed();
    const rename = (title: string) =>
      inDb(object, (sql) =>
        putMember(sql, {
          id: "thread",
          kind: "leaf",
          verifier: "place",
          externalId: "mac/t3:thread-1",
          body: { name: "t3:thread-1 on mac", parentPlaceId: "mac", title },
        }),
      );
    await rename("Before");
    await inDb(object, (sql) => {
      putWire(
        sql,
        wire("edit", { targetId: KITSHN_ROOM_ID, who: "agent", asks: "ana", ops: ["member.set"] }),
      );
      putMember(sql, { id: "crew", kind: "set", body: { name: "crew" } });
    });
    const input = { memberId: "crew", kind: "set", name: "crew", memberIds: ["thread"] };
    const askId = (await op(object, "agent", "member.set", input)).body.askId!;
    expect(askId).toBeTruthy();
    await rename("After");
    expect((await op(object, "ana", "ask.answer", { askId, ...once })).body.ok).toBe(true);
    await rename("Newest");
    expect((await op(object, "agent", "member.set", input)).body.ok).toBe(true);
  });

  it("shows transferred access and approval duties and binds nested Wires to a Member edit", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putWire(
        sql,
        wire("edit", { targetId: KITSHN_ROOM_ID, who: "agent", asks: "ana", ops: ["member.set"] }),
      );
      putMember(sql, { id: "crew", kind: "set", body: { name: "crew" } });
      addMemberEdge(sql, "crew", "bob");
      putWire(sql, wire("crew-access", { who: "crew", level: "view" }));
      putWire(sql, wire("duty", { who: "ci", asks: "crew", level: "use" }));
    });
    const input = {
      memberId: "bob",
      kind: "leaf",
      verifier: "person",
      externalId: "new@example.com",
      name: "bob",
    };
    const askId = (await op(object, "agent", "member.set", input)).body.askId!;
    const effects = (await op(object, "ana", "ask.read", { askId })).body.data?.effects;
    expect(effects).toEqual(
      expect.arrayContaining([
        "Sign-in · person bob@example.com → person new@example.com",
        "person bob@example.com loses control with passkey on lab via bob",
        "person new@example.com gains view on team via crew",
        "person new@example.com gains approval duty for ci · use with approval from crew on team via crew",
      ]),
    );
    expect((await op(object, "agent", "ask.read", { askId })).body.data?.effects).toEqual([]);
    await inDb(object, (sql) => putWire(sql, wire("crew-access", { who: "crew", level: "control" })));
    expect((await op(object, "ana", "ask.answer", { askId, ...once })).body.error?.message).toContain(
      "effects changed",
    );
    const fresh = (await op(object, "agent", "member.set", input)).body.askId;
    expect(fresh).not.toBe(askId);
    expect((await op(object, "ana", "ask.answer", { askId: fresh, ...once })).body.ok).toBe(true);
    expect((await op(object, "agent", "member.set", input)).body.ok).toBe(true);
  });

  it("says in plain words what a member.set creates or renames, also for a new empty group", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putWire(
        sql,
        wire("edit", { targetId: KITSHN_ROOM_ID, who: "agent", asks: "ana", ops: ["member.set"] }),
      );
      putMember(sql, { id: "crew", kind: "set", body: { name: "crew" } });
    });
    const view = async (input: object) => {
      const askId = (await op(object, "agent", "member.set", input)).body.askId!;
      expect(askId).toBeTruthy();
      return (await (await request(object, "ana", `/api/asks/${askId}`)).json()) as {
        text: string;
        effects: string[];
      };
    };
    const empty = await view({
      memberId: null,
      kind: "set",
      name: "family and friends (public)",
      memberIds: [],
    });
    expect(empty.text).toBe('create a group named "family and friends (public)"');
    expect(empty.effects).toEqual(['Create empty group "family and friends (public)"']);
    const filled = await view({ memberId: null, kind: "set", name: "Team", memberIds: ["bob"] });
    expect(filled.text).toBe("create a group named Team");
    expect(filled.effects.slice(0, 2)).toEqual(["Create group Team", "Add bob to Team"]);
    const renamed = await view({ memberId: "crew", kind: "set", name: "Crew mates", memberIds: [] });
    expect(renamed.text).toBe('update the group crew named "Crew mates"');
    expect(renamed.effects).toEqual(['Rename crew → "Crew mates"']);
    // Only a null memberId creates: an unknown id says update, and no effect claims a creation.
    const ghost = await view({ memberId: "ghost", kind: "set", name: "Ghosts", memberIds: [] });
    expect(ghost.text).toBe("update the group ghost named Ghosts");
    expect(ghost.effects.filter((line) => line.startsWith("Create"))).toEqual([]);
    for (const each of [empty, filled, renamed, ghost]) {
      expect(each.text).not.toContain("(none)");
      expect(each.text).not.toMatch(/set the set/);
    }
  });

  it("reviews move access on the server and renews consent after audience changes", async () => {
    const { object, input, askId } = await prepareMove();
    const effects = async (who: Who) => (await op(object, who, "ask.read", { askId })).body.data?.effects;
    expect(await effects("ana")).toContain("bob gains control with passkey via bob on lab");
    expect(await effects("agent")).toEqual([]);
    await inDb(object, (sql) =>
      putWire(sql, wire("public", { targetId: "lab", who: "everyone", level: "view" })),
    );
    expect((await op(object, "ana", "ask.answer", { askId, ...once })).body.error?.message).toContain(
      "effects changed",
    );
    const fresh = (await op(object, "agent", "card.move", input)).body.askId;
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(askId);
    expect((await op(object, "ana", "ask.answer", { askId: fresh, ...once })).body.ok).toBe(true);
    await inDb(object, (sql) =>
      putWire(sql, wire("public", { targetId: "lab", who: "everyone", level: "use" })),
    );
    expect((await op(object, "agent", "card.move", input)).status).toBe(202);
    expect(await inDb(object, (sql) => getCard(sql, "app")?.roomId)).toBe("team");
  });
  it("rechecks both parties before approving and spending a one-shot", async () => {
    const { object, askId } = await prepareMove();
    await inDb(object, (sql) => sql.exec("DELETE FROM wires WHERE id='lab-ask'"));
    expect((await op(object, "ana", "ask.answer", { askId, ...once })).status).toBe(403);
    const call = { cardId: "app", notes: "new" };
    const id = (await op(object, "agent", "card.set_data", call)).body.askId!;
    expect((await op(object, "ana", "ask.answer", { askId: id, ...once })).body.ok).toBe(true);
    await inDb(object, (sql) => sql.exec("DELETE FROM wires WHERE who='ana'"));
    expect((await op(object, "agent", "card.set_data", call)).status).toBe(202);
  });
  it.each([true, false])(
    "revokes the approval as a set, preserves independent authority (edited %s)",
    async (edited) => {
      const { object, askId } = await prepareMove();
      const approval = await op(object, "ana", "ask.answer", { ...once, askId, duration: "1h" });
      const grants = approval.body.data?.grants as { wireIds: string[] };
      expect(grants.wireIds).toHaveLength(2);
      const [app, lab] = grants.wireIds;
      const withdrawal = () =>
        op(object, "ana", "state.access", {
          _passive: true,
          call: { op: "wire.delete", input: { wireId: app } },
        });
      expect((await withdrawal()).body.data?.approvalId).toBe(askId);
      const revoke = { answer: "revoke", askId };
      expect((await op(object, "bob", "ask.answer", revoke)).status).toBe(403);
      await inDb(object, (sql) => {
        if (edited)
          putWire(sql, wire(app!, { targetKind: "card", targetId: "app", who: "agent", level: "view" }));
        putWire(sql, wire("other", { targetId: "lab", who: "agent", level: "use" }));
      });
      if (edited) expect((await withdrawal()).body.data?.approvalId).toBeUndefined();
      const result = await op(object, "ana", "ask.answer", revoke);
      expect(result.body).toMatchObject({
        ok: true,
        data: {
          grants: {
            active: [],
            changed: edited ? [app] : [],
            revoked: true,
            remaining: expect.arrayContaining([
              "Independent · agent retains use via agent on lab for lab",
              expect.stringContaining("Pre-existing · agent"),
            ]),
          },
        },
      });
      const changeId = await inDb(object, (sql) =>
        String(
          sql.exec<{ id: number }>("SELECT id FROM changes WHERE summary=?", "ask.revoke " + askId).one().id,
        ),
      );
      expect((await op(object, "ana", "change.undo", { changeId })).status).toBe(403);
      expect(await inDb(object, (sql) => getWire(sql, lab!))).toBeNull();
      expect(await inDb(object, (sql) => getWire(sql, app!)?.level ?? null)).toBe(edited ? "view" : null);
      expect((await op(object, "ana", "ask.answer", revoke)).body).toEqual(result.body);
      expect((await op(object, "ana", "ask.read", { askId })).body.data?.grants).toEqual(
        result.body.data?.grants,
      );
    },
  );

  it("dedupes a pending Ask and caps each caller at 10", async () => {
    const object = await seed();
    const first = await op(object, "agent", "card.set_data", { cardId: "app", notes: "x" });
    expect([first.status, first.body.askId]).toEqual([202, expect.any(String)]);
    const again = await op(object, "agent", "card.set_data", { cardId: "app", notes: "x" });
    expect(again.body.askId).toBe(first.body.askId);
    for (let index = 1; index < PENDING_ASKS_PER_CALLER; index++)
      expect(
        (await op(object, "agent", "room.create", { name: `r${index}`, parentRoomId: "team" })).status,
      ).toBe(202);
    const capped = await op(object, "agent", "room.create", {
      name: "one too many",
      parentRoomId: "team",
    });
    expect(capped.body.error?.code).toBe("refused");
  });

  it("grants a 1h Wire on approval, so the next matching call runs at once", async () => {
    const object = await seed();
    const input = { cardId: "app", notes: "x" };
    const { body } = await op(object, "agent", "card.set_data", input);
    const askId = body.askId;
    const approve = { askId, answer: "approve", duration: "1h", targetScope: "card", opScope: "op" };
    expect((await op(object, "bob", "ask.answer", approve)).body.error?.code).toBe("refused");
    expect((await op(object, "agent", "ask.answer", approve)).body.error?.code).toBe("refused");
    const answered = await op(object, "ana", "ask.answer", approve);
    expect(answered.body).toMatchObject({ ok: true, data: { grants: { active: [expect.any(String)] } } });
    const granted = await inDb(object, (sql) =>
      getWire(sql, (answered.body.data!.grants as { wireIds: string[] }).wireIds[0]!),
    );
    expect(granted).toMatchObject({
      targetKind: "card",
      targetId: "app",
      who: "agent",
      ops: ["card.set_data"],
    });
    expect(granted?.endsAt).toBeGreaterThan(Date.now() + HOUR - 60_000);
    expect((await op(object, "agent", "card.set_data", { cardId: "app", notes: "y" })).body.ok).toBe(true);
    // The Wire covers only this op on this card.
    expect(
      (await op(object, "agent", "card.set_data", { cardId: "site", notes: "x" })).body.error?.code,
    ).toBe("refused");
    expect((await op(object, "agent", "room.create", { name: "x", parentRoomId: "team" })).status).toBe(202);
    expect((await op(object, "ana", "ask.answer", approve)).body.error?.code).toBe("invalid");
  });

  it("runs the re-send of a one-shot approval once (K-1714), and a denied Ask stays denied", async () => {
    const object = await seed();
    const input = { name: "lab-folder", parentRoomId: "team" };
    const asked = await op(object, "agent", "room.create", input);
    const once = {
      askId: asked.body.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect((await op(object, "ana", "ask.answer", once)).body).toEqual({ ok: true, data: {} });
    // The approval binds the text and the whole input: a re-send with another input asks again.
    const other = await op(object, "agent", "room.create", { ...input, name: "other-folder" });
    expect(other.status).toBe(202);
    expect(other.body.askId).not.toBe(asked.body.askId);
    expect((await op(object, "agent", "room.create", input)).body.ok).toBe(true);
    const next = await op(object, "agent", "room.create", input);
    expect(next.status).toBe(202);
    expect(next.body.askId).not.toBe(asked.body.askId);
    expect((await op(object, "ana", "ask.answer", { askId: next.body.askId, answer: "deny" })).body.ok).toBe(
      true,
    );
    expect((await op(object, "agent", "room.create", input)).body.askId).not.toBe(next.body.askId);
  });

  it("never makes an Ask or spends a waiting approval for a call with X-Kitshn-No-Ask", async () => {
    const object = await seed();
    const input = { name: "lab-folder", parentRoomId: "team" };
    const noAsk = async (who: Who, value = "1") => {
      const response = await request(object, who, "/op/room.create", {
        method: "POST",
        body: JSON.stringify(input),
        headers: { "x-kitshn-no-ask": value },
      });
      return { status: response.status, body: (await response.json()) as OpAnswer };
    };
    const asks = () => inDb(object, (sql) => sql.exec("SELECT count(*) AS n FROM asks").one()["n"]);
    expect(await noAsk("agent")).toEqual({
      status: 403,
      body: { ok: false, error: { code: "refused", message: "Skipped because X-Kitshn-No-Ask is set." } },
    });
    expect(await asks()).toBe(0);
    // A one-shot approval waits for the real call: the call with the header neither runs nor spends it.
    const asked = await op(object, "agent", "room.create", input);
    const once = {
      askId: asked.body.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect((await op(object, "ana", "ask.answer", once)).body.ok).toBe(true);
    expect((await noAsk("agent")).status).toBe(403);
    expect((await op(object, "agent", "room.create", input)).body.ok).toBe(true);
    expect(await asks()).toBe(1);
    // A call that a Wire allows runs as usual, and the header takes only 1.
    expect((await noAsk("ana")).body.ok).toBe(true);
    expect((await noAsk("ana", "yes")).status).toBe(400);
  });

  it("serves the Approval UI only the Asks that the viewer made or answers", async () => {
    const object = await seed();
    const { body } = await op(object, "agent", "card.set_data", { cardId: "app", notes: "x" });
    const pending = async (who: Who) =>
      ((await (await request(object, who, "/api/asks/pending")).json()) as { asks: { id: string }[] }).asks;
    expect((await pending("ana")).map((ask) => ask.id)).toEqual([body.askId]);
    expect(await pending("bob")).toEqual([]);
    const read = await request(object, "agent", `/api/asks/${body.askId}`);
    expect(await read.json()).toMatchObject({ op: "card.set_data", state: "pending", caller: "agent" });
    expect((await request(object, "bob", `/api/asks/${body.askId}`)).status).toBe(404);
    expect((await op(object, "agent", "ask.cancel", { askId: body.askId })).body.ok).toBe(true);
    expect(await pending("ana")).toEqual([]);
  });
});

describe("change.undo", () => {
  it("reverses a change, refuses a second undo, and undoes the undo", async () => {
    const object = await seed();
    const changed = await op(object, "ana", "card.set_data", { cardId: "app", notes: "x" });
    const undone = await op(object, "ana", "change.undo", { changeId: changed.body.data?.changeId });
    expect(undone.body.ok).toBe(true);
    expect((await inDb(object, (sql) => getCard(sql, "app")))?.notes).toBe("");
    expect(
      (await op(object, "ana", "change.undo", { changeId: changed.body.data?.changeId })).body.error?.code,
    ).toBe("invalid");
    expect((await op(object, "ana", "change.undo", { changeId: undone.body.data?.changeId })).body.ok).toBe(
      true,
    );
    expect((await inDb(object, (sql) => getCard(sql, "app")))?.notes).toBe("x");
  });

  it("brings back a deleted Wire and removes a created room", async () => {
    const object = await seed();
    const deleted = await op(object, "ana", "wire.delete", { wireId: "w-lab" });
    await op(object, "ana", "change.undo", { changeId: deleted.body.data?.changeId });
    expect(await inDb(object, (sql) => getWire(sql, "w-lab"))).toMatchObject({
      who: "bob",
      needsPasskey: true,
    });
    const created = await op(object, "ana", "room.create", {
      name: "Folder",
      parentRoomId: "team",
    });
    const roomId = String(created.body.data?.roomId);
    expect(await inDb(object, (sql) => getRoom(sql, roomId))).toMatchObject({ parentRoomId: "team" });
    await op(object, "ana", "change.undo", { changeId: created.body.data?.changeId });
    expect(await inDb(object, (sql) => getRoom(sql, roomId))).toBeNull();
  });
});

describe("card and Room ops", () => {
  it("creates a card, sets its data, renames and publishes a Room, and undoes each", async () => {
    const object = await seed();
    const undo = async (change: { body: OpAnswer }) =>
      (await op(object, "ana", "change.undo", { changeId: change.body.data?.changeId })).body.ok;

    const created = await op(object, "ana", "card.create", {
      kind: "file",
      roomId: "team",
      placeId: null,
      body: { name: "new.txt", hostname: null },
    });
    const cardId = String(created.body.data?.cardId);
    expect(await inDb(object, (sql) => getCard(sql, cardId))).toMatchObject({
      roomId: "team",
      capabilities: { workload: { config: { driver: "site" } } },
    });
    expect(await undo(created)).toBe(true);
    expect(await inDb(object, (sql) => getCard(sql, cardId))).toBeNull();

    // values_meta is undoable: Undo writes its earlier config back, after it checks card.set_capability again.
    const data = await op(object, "ana", "card.set_capability", {
      cardId: "vault",
      capability: "values_meta",
      config: { allowInPreviews: false },
    });
    expect(await configsOf(object, "vault")).toEqual({ values_meta: { allowInPreviews: false } });
    expect(await undo(data)).toBe(true);
    expect(await configsOf(object, "vault")).toEqual({ values_meta: {} });

    const renamed = await op(object, "ana", "room.rename", { roomId: "team", name: "Team" });
    expect(await inDb(object, (sql) => getRoom(sql, "team")?.name)).toBe("Team");
    expect(await undo(renamed)).toBe(true);
    expect(await inDb(object, (sql) => getRoom(sql, "team")?.name)).toBe("team");

    const published = await op(object, "ana", "wire.set", {
      ...share("app"),
      targetKind: "room",
      targetId: "team",
    });
    const everyoneOnTeam = () => inDb(object, (sql) => getWire(sql, String(published.body.data?.wireId)));
    expect(await everyoneOnTeam()).toMatchObject({ who: "everyone", targetId: "team" });
    expect(await undo(published)).toBe(true);
    expect(await everyoneOnTeam()).toBeNull();
  });

  it("changes only the card row with card.set_data, never a capability or a value", async () => {
    const object = await seed();
    const before = await configsOf(object, "app");
    expect(
      (await op(object, "ana", "card.set_data", { cardId: "app", name: "App", notes: "n" })).body.ok,
    ).toBe(true);
    expect(await inDb(object, (sql) => getCard(sql, "app"))).toMatchObject({ name: "App", notes: "n" });
    expect(await configsOf(object, "app")).toEqual(before);
    // Keys that are no field of the card row are no input of the op at all.
    expect(
      (await op(object, "ana", "card.set_data", { cardId: "app", data: { hostname: null } })).body.error
        ?.code,
    ).toBe("invalid");
  });

  it("refuses Private Room edits, kernel card kinds and a place that is not a place", async () => {
    const object = await seed();
    const code = async (name: string, input: unknown, who: Who = "ana") =>
      (await op(object, who, name, input)).body.error?.code;
    expect(await code("room.rename", { roomId: "private", name: "Mine" })).toBe("invalid");
    expect(await code("wire.set", { ...share("app"), targetKind: "room", targetId: "private" })).toBe(
      "invalid",
    );
    const card = { roomId: "team", placeId: null, body: {} };
    expect(await code("card.create", { ...card, kind: "place" })).toBe("invalid");
    expect(await code("card.create", { ...card, kind: "file", placeId: "app" })).toBe("invalid");
    expect(await code("card.create", { ...card, kind: "file", roomId: "gone" })).toBe("not-found");
    expect(await code("card.create", { ...card, kind: "file" }, "bob")).toBe("refused");
    // The Private room needs control on admin, which ana holds.
    expect(
      (await op(object, "ana", "card.create", { ...card, kind: "file", roomId: "private" })).body.ok,
    ).toBe(true);
  });
});

describe("the top Room", () => {
  it("stays as it is, holds no cards or Folders, and gives its Wires to every Room", async () => {
    const object = await seed();
    const code = async (name: string, input: unknown, who: Who = "ana") =>
      (await op(object, who, name, input)).body.error?.code;
    const refused: [string, unknown][] = [
      ["room.rename", { roomId: "kitshn", name: "Top" }],
      ["room.delete", { roomId: "kitshn" }],
      ["room.move", { roomId: "kitshn", toParentRoomId: "team" }],
      ["room.move", { roomId: "lab", toParentRoomId: "kitshn" }],
      ["room.create", { name: "F", parentRoomId: "kitshn" }],
      ["card.move", { cardId: "app", toRoomId: "kitshn" }],
      ["card.create", { kind: "file", roomId: "kitshn", placeId: null, body: {} }],
    ];
    for (const [name, input] of refused) expect(await code(name, input), name).toBe("invalid");
    // Checked before the gate: no Ask is made for an op that can only fail.
    expect(await code("card.move", { cardId: "app", toRoomId: "kitshn" }, "bob")).toBe("invalid");

    const manage = {
      wireId: null,
      targetKind: "room",
      targetId: "kitshn",
      who: "stranger",
      level: "control",
      ops: ["*"],
      needsPasskey: false,
      asks: null,
      endsAt: null,
    };
    expect(await code("wire.set", manage, "bob")).toBe("refused");
    expect(await code("room.rename", { roomId: "lab", name: "Lab" }, "stranger")).toBe("refused");
    expect((await op(object, "ana", "wire.set", manage)).body.ok).toBe(true);
    // The Wire reaches a Room that held no Wire for the stranger, and Private through admin.
    expect((await op(object, "stranger", "room.rename", { roomId: "lab", name: "Lab" })).body.ok).toBe(true);
    const inPrivate = { kind: "file", roomId: "private", placeId: null, body: {} };
    expect((await op(object, "stranger", "card.create", inPrivate)).body.ok).toBe(true);
  });
});

describe("OAuth Members", () => {
  const leaf = { kind: "leaf", name: "App", verifier: "oauth", externalId: "connection" };
  const id = "connection";
  async function connected() {
    const object = await seed();
    await inDb(object, (sql) =>
      putMember(sql, { id, kind: "leaf", verifier: "oauth", externalId: id, body: {} }),
    );
    return object;
  }

  it("reads an OAuth Member without admitting it to the generic kernel", async () => {
    const object = await connected();
    const owner = await request(object, "ana", "/api/state");
    expect(owner.status).toBe(200);
    expect(await owner.json()).toMatchObject({
      members: expect.arrayContaining([expect.objectContaining({ id, verifier: "oauth" })]),
    });
    const caller = { verifier: "oauth", externalId: id };
    expect((await request(object, caller, "/api/state")).status).toBe(403);
    expect((await op(object, caller, "wire.set", share("app"))).body.error?.message).toMatch(/OAuth/);
  });

  it("checks authority before referring to a managed identity and refuses invalid proposals before an Ask", async () => {
    const object = await connected();
    for (const who of [id, "bob"]) {
      const set = { memberId: null, kind: "set", name: "group", memberIds: [who] };
      const member = await op(object, "stranger", "member.set", set);
      const wire = await op(object, "stranger", "wire.set", { ...share("app"), who });
      for (const reply of [member, wire]) {
        expect(reply.body.error?.code).toBe("refused");
        expect(reply.body.error?.message).not.toMatch(/OAuth/);
      }
    }
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("edit", { targetId: KITSHN_ROOM_ID, who: "agent", asks: "ana", ops: ["member.set"] }),
      ),
    );
    const grouping = await op(object, "agent", "member.set", {
      memberId: null,
      kind: "set",
      name: "Team",
      memberIds: [id],
    });
    expect(grouping.body.error?.code).toBe("invalid");
    expect(grouping.body.askId).toBeUndefined();
    const proposal = await op(object, "agent", "wire.set", { ...share("app"), who: id });
    expect(proposal.body.error?.code).toBe("invalid");
    expect(proposal.body.askId).toBeUndefined();
  });

  it("refuses manual creation, conversion in either direction, rebinding and membership", async () => {
    const object = await connected();
    for (const input of [
      { ...leaf, memberId: null, externalId: "new" },
      { ...leaf, memberId: "bob", externalId: "new" },
      { ...leaf, memberId: id, verifier: "person", externalId: "app@example.com" },
      { ...leaf, memberId: id, externalId: "new" },
      { memberId: null, name: "Group", kind: "set", memberIds: [id] },
      { memberId: null, name: "Identity", kind: "identity", leafIds: [id] },
    ]) {
      expect((await op(object, "ana", "member.set", input)).body.error?.code).toBe("invalid");
    }
    await inDb(object, (sql) => {
      expect(getMember(sql, id)).toMatchObject({ verifier: "oauth", externalId: id });
      expect(getMember(sql, "bob")).toMatchObject({ verifier: "person" });
    });
  });

  it("only narrows the existing finite Card grant and never restores it through Undo", async () => {
    const object = await connected();
    const grant = {
      ...share("app"),
      wireId: "consent",
      who: id,
      level: "use" as const,
      targetKind: "card" as const,
      ops: ["jobs.list", "jobs.get"],
      endsAt: Date.now() + HOUR,
      asks: "ana",
      needsPasskey: true,
    };
    const { wireId, ...fields } = grant;
    await inDb(object, (sql) => putWire(sql, wire(wireId, fields)));
    const preview = await op(object, "ana", "state.access", {
      _passive: true,
      call: { op: "wire.set", input: { ...grant, ops: null } },
    });
    expect(preview.body.data).toMatchObject({ kind: "blocked", reason: "invalid-wire" });
    for (const edit of [
      { wireId: null },
      { who: "bob" },
      { targetId: "vault" },
      { targetKind: "room", targetId: "kitshn" },
      { level: "control" },
      { endsAt: null },
      { endsAt: grant.endsAt + 1 },
      { asks: null },
      { needsPasskey: false },
      { ops: null },
      { ops: ["*"] },
      { ops: ["secrets.read.KEY"] },
      { ops: ["jobs.list", "jobs.get", "jobs.run"] },
      { wireId: null, who: "bob", asks: id },
    ]) {
      expect((await op(object, "ana", "wire.set", { ...grant, ...edit })).body.error?.code).toBe("invalid");
    }
    expect(await inDb(object, (sql) => getWire(sql, wireId))).toEqual({ id: wireId, ...fields });
    const narrowing = await op(object, "ana", "state.access", {
      _passive: true,
      call: { op: "wire.set", input: { ...grant, level: "view", ops: ["jobs.list"] } },
    });
    expect(narrowing.body.data?.effects).toEqual([
      expect.stringContaining("Replace"),
      expect.stringContaining("jobs.list"),
    ]);
    const reduce = async (name: string, input: unknown) => {
      const result = await op(object, "ana", name, input);
      expect(result.body.ok).toBe(true);
      const undo = await op(object, "ana", "change.undo", { changeId: result.body.data?.changeId });
      expect(undo.body.error?.code).toBe("refused");
      return String(result.body.data?.changeId);
    };
    await reduce("wire.set", { ...grant, level: "view", ops: ["jobs.list"], endsAt: grant.endsAt - 1000 });
    expect(await inDb(object, (sql) => getWire(sql, wireId))).toMatchObject({
      level: "view",
      ops: ["jobs.list"],
    });
    const changeId = await reduce("wire.delete", { wireId });
    // Even a historical patch without the Undo marker cannot recreate the grant.
    await inDb(object, (sql) => {
      sql.exec("UPDATE changes SET undo_blocked=NULL WHERE id=?", changeId);
    });
    expect((await op(object, "ana", "change.undo", { changeId })).body.error?.code).toBe("invalid");
    expect(await inDb(object, (sql) => getWire(sql, wireId))).toBeNull();
    await reduce("member.delete", { memberId: id });
    expect(await inDb(object, (sql) => getMember(sql, id))).toBeNull();
  });
});

describe("wire.set grant cap", () => {
  const once = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  const proposal = {
    wireId: null,
    targetKind: "card",
    targetId: "app",
    who: "bob",
    level: "use",
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  };
  const viewGrant = async (object: string, who: Who, id: string) =>
    (await request(object, who, `/api/asks/${id}`)).json();
  const requestAccess = async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putWire(sql, wire("w-agent", { who: "agent", asks: "ana", ops: ["*"] }));
    });
    const request = () => op(object, "agent", "wire.set", proposal);
    const asked = await request();
    expect(asked.status).toBe(202);
    const askId = asked.body.askId!;
    return { object, request, askId };
  };

  it("cancels only the caller's unused one-time Wire approval", async () => {
    const { object, request, askId } = await requestAccess();
    expect((await op(object, "ana", "ask.answer", { askId, ...once })).body.ok).toBe(true);
    expect((await op(object, "bob", "ask.cancel", { askId })).body.ok).toBe(false);
    expect((await op(object, "agent", "ask.cancel", { askId })).body.ok).toBe(true);
    expect((await op(object, "agent", "ask.read", { askId })).body.data).toMatchObject({
      nextAction: { kind: "stop", reason: "withdrawn" },
    });
    const next = await request();
    expect(next.status).toBe(202);
    expect(next.body.askId).not.toBe(askId);
    expect((await op(object, "ana", "ask.answer", { askId: next.body.askId, ...once })).body.ok).toBe(true);
    expect((await request()).body.ok).toBe(true);
    expect((await op(object, "agent", "ask.cancel", { askId: next.body.askId })).body.ok).toBe(false);
  });
  it("lets an approver confer the exact new Wire once, without giving the agent delegation rights", async () => {
    const { object, request, askId } = await requestAccess();
    expect(await viewGrant(object, "ana", askId)).toMatchObject({
      oneUse: true,
      requestedDuration: "once",
      effects: ["bob gains full use on app.txt permanently.", "Approval permits one creation of this Wire."],
    });
    expect((await request()).body.askId).toBe(askId);
    expect((await op(object, "ana", "ask.answer", { askId, ...once, duration: "1h" })).body.error?.code).toBe(
      "invalid",
    );
    expect((await op(object, "ana", "ask.answer", { askId, ...once })).body.ok).toBe(true);
    for (const change of [{ who: "agent" }, { targetId: "worker" }, { level: "control" }]) {
      const other = await op(object, "agent", "wire.set", { ...proposal, ...change });
      expect(other.status).toBe(202);
      expect(other.body.askId).not.toBe(askId);
    }
    const granted = await request();
    expect(granted.body.ok).toBe(true);
    const id = String(granted.body.data?.wireId);
    expect(await inDb(object, (sql) => getWire(sql, id))).toMatchObject({
      id,
      who: "bob",
      level: "use",
      targetId: "app",
      ops: null,
      asks: null,
    });
    expect((await request()).status).toBe(202);
    expect((await op(object, "ana", "ask.answer", { askId, answer: "revoke" })).body.ok).toBe(true);
    expect(await inDb(object, (sql) => getWire(sql, id))).toBeNull();
  });

  it("shows public membership through nested sets and requires new consent after the set changes", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      for (const id of ["crew", "teamset"]) putMember(sql, { id, kind: "set", body: { name: id } });
      addMemberEdge(sql, "teamset", "everyone");
      addMemberEdge(sql, "crew", "teamset");
    });
    const grant = { ...proposal, who: "crew" };
    const askId = (await op(object, "agent", "wire.set", grant)).body.askId!;
    expect(await viewGrant(object, "ana", askId)).toMatchObject({
      decision: {
        lines: expect.arrayContaining([
          { text: expect.stringContaining("Anyone on the internet"), kind: "public" },
        ]),
        undo: "history",
        access: "forever",
      },
      effects: expect.arrayContaining([
        expect.stringContaining("Anyone on the internet"),
        expect.stringContaining("Current recipients (1)"),
      ]),
    });
    expect(await viewGrant(object, "agent", askId)).toMatchObject({
      effects: [],
      review: null,
      decision: { headline: null, lines: [], access: null },
    });
    await inDb(object, (sql) => addMemberEdge(sql, "crew", "bob"));
    expect((await op(object, "ana", "ask.answer", { askId, ...once })).body.ok).toBe(false);
    const keyed = (await op(object, "agent", "wire.set", { ...grant, needsPasskey: true })).body.askId!;
    const view = await viewGrant(object, "ana", keyed);
    expect(view).not.toMatchObject({
      decision: { lines: expect.arrayContaining([expect.objectContaining({ kind: "public" })]) },
    });
    expect(view).toMatchObject({
      effects: expect.arrayContaining([expect.stringContaining("Current recipients (1) · bob")]),
    });
  });

  it("shows the same Wire review when a person steps up with a passkey", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putWire(sql, wire("w-step", { who: "bob", asks: "bob", ops: ["wire.set"] }));
      putWire(sql, wire("w-key", { who: "bob", needsPasskey: true }));
    });
    const askId = (await op(object, "bob", "wire.set", { ...proposal, who: "stranger" })).body.askId!;
    const expected = {
      effects: expect.arrayContaining([expect.stringContaining("stranger gains full use")]),
      review: expect.any(String),
    };
    expect(await viewGrant(object, "bob", askId)).toMatchObject({ ...expected, needsPasskey: true });
    expect((await op(object, "bob", "ask.read", { askId })).body.data).toMatchObject(expected);
    expect((await op(object, "bob", "ask.answer", { askId, ...once })).body.error?.code).toBe("passkey");
    expect(
      (await op(object, "bob", "ask.answer", { askId, ...once }, { passkeyRoute: true, passkeyApp: true }))
        .body.ok,
    ).toBe(true);
  });

  it("does not approve or spend a request for a missing Member or an expired Wire", async () => {
    const object = await seed();
    for (const change of [{ who: "absent" }, { asks: "absent" }, { endsAt: Date.now() - 1 }]) {
      expect((await op(object, "agent", "wire.set", { ...proposal, ...change })).body.error?.code).toBe(
        "invalid",
      );
    }
    const now = Date.now();
    const input = { ...proposal, endsAt: now + 1000 };
    const invoke = (who: string, op: string, input: unknown, at: number, passkey = false) =>
      runInDurableObject(stub(object), (_, state) =>
        runOp(
          state.storage,
          { memberId: who as MemberId, passkey, preview: false, ask: NO_ASK_HINT, plugin: null },
          op,
          input,
          at,
          {
            askKey: new Uint8Array(32),
            registry: createRegistry([]),
            body: null,
            publish: () => {},
          },
        ),
      );
    const asked = await invoke("agent", "wire.set", input, now);
    if (!("askId" in asked.result)) throw Error("Expected a Wire request");
    const { askId } = asked.result;
    expect((await invoke("ana", "ask.answer", { askId, ...once }, input.endsAt)).result).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    await inDb(object, (sql) => {
      putWire(sql, wire("request", { who: "bob", ops: ["wire.set"], asks: "ana" }));
      putWire(sql, wire("keyed", { who: "bob", level: "use", needsPasskey: true }));
    });
    const second = { ...input, who: "stranger", endsAt: now + 2000 };
    const fresh = await invoke("bob", "wire.set", second, now + 1001);
    if (!("askId" in fresh.result)) throw Error("Expected a fresh request");
    expect(
      (await invoke("ana", "ask.answer", { ...once, askId: fresh.result.askId }, now + 1002)).result.ok,
    ).toBe(true);
    expect((await invoke("bob", "wire.set", second, second.endsAt, true)).result).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    expect((await op(object, "bob", "ask.read", { askId: fresh.result.askId })).body.data?.used).toBe(false);
  });

  it("keeps a denied or cancelled proposal separate from a later request", async () => {
    const { object, request, askId } = await requestAccess();
    expect((await op(object, "ana", "ask.answer", { askId, answer: "deny" })).body.ok).toBe(true);
    const second = (await request()).body.askId!;
    expect(second).not.toBe(askId);
    expect((await op(object, "agent", "ask.cancel", { askId: second })).body.ok).toBe(true);
    expect((await op(object, "ana", "ask.answer", { askId: second, ...once })).body.ok).toBe(false);
    expect((await request()).status).toBe(202);
    expect(
      await inDb(object, (sql) => [...loadGraph(sql).wires.values()].filter((w) => w.targetId === "app")),
    ).toEqual([]);
  });

  it("requires the approver to hold the requested level, including passkey proof", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putWire(sql, wire("w-agent", { who: "agent", asks: "bob" }));
      putWire(sql, wire("w-bob", { who: "bob", ops: ["wire.set"] }));
    });
    const request = () => op(object, "agent", "wire.set", proposal);
    const askId = (await request()).body.askId;
    expect((await op(object, "bob", "ask.answer", { askId, ...once })).body.error?.code).toBe("refused");
    await inDb(object, (sql) =>
      putWire(sql, wire("w-extra", { who: "bob", level: "use", needsPasskey: true })),
    );
    const fresh = (await request()).body.askId!;
    expect(await viewGrant(object, "bob", fresh)).toMatchObject({ needsPasskey: true });
    expect((await op(object, "bob", "ask.answer", { askId: fresh, ...once })).body.error?.code).toBe(
      "passkey",
    );
    expect(
      (
        await op(
          object,
          "bob",
          "ask.answer",
          { askId: fresh, ...once },
          { passkeyRoute: true, passkeyApp: true },
        )
      ).body.ok,
    ).toBe(true);
    await inDb(object, (sql) => deleteWire(sql, "w-extra"));
    expect((await request()).status).toBe(202);
  });

  it("keeps direct mutations and replacements capped and refuses when request authority disappears", async () => {
    const { object, request, askId } = await requestAccess();
    expect((await op(object, "agent", "wire.set", { ...proposal, wireId: "w-ci" })).status).toBe(403);
    expect((await op(object, "stranger", "wire.set", proposal)).status).toBe(403);
    expect((await op(object, "ana", "ask.answer", { askId, ...once })).body.ok).toBe(true);
    await inDb(object, (sql) => deleteWire(sql, "w-agent"));
    expect((await request()).status).toBe(403);
  });

  it("refuses a Wire that gives more than the caller holds on its target", async () => {
    const object = await seed();
    const wireOn = (targetId: string, who: string, fields: Record<string, unknown>) => ({
      wireId: null,
      targetKind: "room",
      targetId,
      who,
      level: "control",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
      ...fields,
    });
    // Every op on the top Room covers wire.set, but not the full level.
    expect((await op(object, "ana", "wire.set", wireOn("kitshn", "stranger", { ops: ["*"] }))).body.ok).toBe(
      true,
    );
    const full = await op(object, "stranger", "wire.set", wireOn("kitshn", "stranger", {}));
    expect(full.body.error).toMatchObject({
      code: "refused",
      message: expect.stringContaining("more than you hold"),
    });
    expect((await op(object, "stranger", "wire.set", wireOn("team", "bob", {}))).body.error?.code).toBe(
      "refused",
    );
    expect(
      (await op(object, "stranger", "wire.set", wireOn("team", "bob", { ops: ["exec.*"] }))).body.ok,
    ).toBe(true);
    // A Wire narrowed to leave exec out cannot pass exec on.
    expect(
      (await op(object, "ana", "wire.set", wireOn("kitshn", "agent", { ops: ["wire.set", "card.*"] }))).body
        .ok,
    ).toBe(true);
    expect(
      (await op(object, "agent", "wire.set", wireOn("team", "ci", { ops: ["exec.*"] }))).body.error?.code,
    ).toBe("refused");
    expect(
      (await op(object, "agent", "wire.set", wireOn("team", "ci", { ops: ["card.move"] }))).body.ok,
    ).toBe(true);
  });
});

describe("Undo of a capability", () => {
  it("checks card.set_capability again for an undoable capability, and keeps every secret value out of History", async () => {
    const object = await seed();
    const metaOf = () => inDb(object, (sql) => getCard(sql, "vault")?.capabilities.values_meta?.config);
    const before = await metaOf();
    const set = await op(object, "ana", "card.set_capability", {
      cardId: "vault",
      capability: "values_meta",
      config: { allowInPreviews: true },
    });
    expect(set.body.ok).toBe(true);
    const changeId = set.body.data?.changeId;
    // bob may undo changes of the card, but not set its capabilities: Undo writes values_meta as if bob set it now.
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-bob-undo", { targetKind: "card", targetId: "vault", who: "bob", ops: ["change.undo"] }),
      ),
    );
    expect((await op(object, "bob", "change.undo", { changeId })).status).toBe(403);
    expect(await metaOf()).toEqual({ allowInPreviews: true });
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-bob-undo", {
          targetKind: "card",
          targetId: "vault",
          who: "bob",
          ops: ["change.undo", "card.set_capability"],
        }),
      ),
    );
    expect((await op(object, "bob", "change.undo", { changeId })).body.ok).toBe(true);
    expect(await metaOf()).toEqual(before);

    // A secret or a plain value never lands in History: no change holds the value, and none writes the values table.
    for (const [name, key, value] of [
      ["secrets.set", "TOKEN", "a-secret-value-1234"],
      ["values.set", "REGION", "a-plain-value-5678"],
    ] as const)
      expect(
        (await op(object, "ana", name, { cardId: "vault", key, value, preview: false })).body.ok,
        name,
      ).toBe(true);
    const patches = await inDb(object, (sql) =>
      sql
        .exec<{ patch: string }>("SELECT patch FROM changes")
        .toArray()
        .map((row) => row.patch),
    );
    for (const value of ["a-secret-value-1234", "a-plain-value-5678"])
      expect(
        patches.some((patch) => patch.includes(value)),
        value,
      ).toBe(false);
    expect(patches.some((patch) => patch.includes('"table":"values"'))).toBe(false);
  });
});

describe("Undo of card.create", () => {
  it("refuses to delete a card that holds keys, as card.delete does", async () => {
    const object = await seed();
    const created = await op(object, "ana", "card.create", {
      name: "keys",
      roomId: "team",
      placeId: null,
      capabilities: {},
    });
    const cardId = String(created.body.data?.cardId);
    expect(
      (await op(object, "ana", "secrets.set", { cardId, key: "TOKEN", value: "kept-secret", preview: false }))
        .body.ok,
    ).toBe(true);
    const undone = await op(object, "ana", "change.undo", { changeId: created.body.data?.changeId });
    expect(undone.body.error?.message).toContain("holds keys");
    expect(await inDb(object, (sql) => [getCard(sql, cardId)?.name, valueKeys(sql, cardId)])).toEqual([
      "keys",
      ["TOKEN"],
    ]);
  });
});

describe("approving a read of a key", () => {
  it("grants every read of the card at the whole level, never full control", async () => {
    const object = await seed();
    expect(
      (await op(object, "ana", "secrets.set", { cardId: "vault", key: "TOKEN", value: "t", preview: false }))
        .body.ok,
    ).toBe(true);
    // The agent holds team only after ana answers.
    const asked = await op(object, "agent", "secrets.read", { cardId: "vault", key: "TOKEN" });
    expect(asked.status).toBe(202);
    const approve = {
      askId: asked.body.askId,
      answer: "approve",
      duration: "1h",
      targetScope: "card",
      opScope: "level",
    };
    expect((await op(object, "ana", "ask.answer", approve)).body.ok).toBe(true);
    const granted = await inDb(object, (sql) =>
      [...loadGraph(sql).wires.values()].filter((each) => each.who === "agent" && each.targetId === "vault"),
    );
    expect(granted).toMatchObject([
      { targetKind: "card", level: "control", ops: ["secrets.read.*", "values.read.*"] },
    ]);
  });

  it("grants reads (never full control) when approving secrets.inject for a missing key at the whole level", async () => {
    const object = await seed();
    const asked = await op(object, "agent", "secrets.inject", { cardId: "vault", keys: ["MISSING"] });
    expect(asked.status).toBe(202);
    expect(
      (
        await op(object, "ana", "ask.answer", {
          askId: asked.body.askId,
          answer: "approve",
          duration: "1h",
          targetScope: "card",
          opScope: "level",
        })
      ).body.ok,
    ).toBe(true);
    const granted = await inDb(object, (sql) =>
      [...loadGraph(sql).wires.values()].filter((each) => each.who === "agent" && each.targetId === "vault"),
    );
    expect(granted).toMatchObject([
      { targetKind: "card", level: "control", ops: ["secrets.read.*", "values.read.*"] },
    ]);
  });
});

describe("workloads by place", () => {
  it("runs each driver only where it can: a site on either, a Worker on place-edge, the rest on a machine", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(sql, legacyCard({ id: "box", kind: "place", placeId: null, roomId: "team", body: {} })),
    );
    const create = (placeId: string | null, capabilities: Record<string, JsonObject>) =>
      op(object, "ana", "card.create", { name: "x", roomId: "team", placeId, capabilities });
    // A site with no place runs on place-edge; a site may run on a machine too.
    const edgeSite = await create(null, { workload: { driver: "site" } });
    expect(await inDb(object, (sql) => getCard(sql, String(edgeSite.body.data?.cardId))?.placeId)).toBe(
      "place-edge",
    );
    expect((await create("box", { workload: { driver: "site" } })).body.ok).toBe(true);
    // A Worker runs on the edge only, a Compose app or a service on a machine only.
    expect((await create("box", { workload: { driver: "cf-worker" } })).body.error?.code).toBe("invalid");
    expect((await create("place-edge", { workload: { driver: "compose" } })).body.error?.code).toBe(
      "invalid",
    );
    expect((await create(null, { workload: { driver: "service" } })).body.error?.code).toBe("invalid");
    expect((await create("box", { workload: { driver: "service" } })).body.ok).toBe(true);
  });
});

describe("card.set_place", () => {
  it("ignores abandoned staging during first placement and recovery but fences activation and Active Site writes", async () => {
    const object = await seed();
    const move = (cardId: string, placeId: string) =>
      op(object, "ana", "card.set_place", { cardId, placeId });
    await inDb(object, (sql) => {
      putCard(sql, legacyCard({ id: "box", kind: "place", placeId: null, roomId: "team", body: {} }));
      for (const id of ["docs", "live"]) {
        putCard(
          sql,
          legacyCard({
            id,
            kind: "site",
            placeId: null,
            roomId: "team",
            body: id === "live" ? { active: {} } : {},
          }),
        );
        sql.exec(
          "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan) VALUES (?,?, 'ana',?,'{}','staging',0,'{}')",
          id,
          id,
          id,
        );
      }
    });
    expect((await move("docs", "box")).body.ok).toBe(true);
    await inDb(object, (sql) => {
      for (const id of ["docs", "live"])
        sql.exec(
          "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan) VALUES (?,?, 'ana',?,'{}','confirmed',1,?)",
          id + "-old",
          id,
          id + "-old",
          JSON.stringify({ placeId: id === "live" ? "box" : "place-edge" }),
        );
      sql.exec("UPDATE site_releases SET state='activating' WHERE revision='docs'");
    });
    expect((await move("docs", "place-edge")).body.error?.message).toContain("Wait");
    await inDb(object, (sql) => {
      sql.exec("UPDATE site_releases SET state='staging' WHERE revision='docs'");
    });
    expect((await move("docs", "place-edge")).body.ok).toBe(true);
    expect((await move("live", "box")).body.error?.message).toContain("site.export");
  });

  it("checks the legacy edge prefix for placement and Undo, even without an index file", async () => {
    const object = await seed();
    const cardId = "docs";
    await inDb(object, (sql) => {
      putCard(sql, legacyCard({ id: "box", kind: "place", placeId: null, roomId: "team", body: {} }));
      putCard(sql, legacyCard({ id: cardId, kind: "site", placeId: "box", roomId: "team", body: {} }));
    });
    const move = (placeId: string) => op(object, "ana", "card.set_place", { cardId, placeId });
    const initial = await move("place-edge");
    const path = "assets/style.css";
    const response = await request(object, "ana", "/op/files.publish", {
      method: "POST",
      body: "hello",
      headers: { [INPUT_HEADER]: JSON.stringify({ cardId, path, contentType: "text/css" }) },
    });
    expect(response.status).toBe(200);
    expect((await move("box")).body.error?.message).toContain("cannot transfer");
    const detail = await request(object, "ana", "/api/changes/" + initial.body.data?.changeId);
    expect(await detail.json()).toMatchObject({
      undoable: false,
      undoBlockedReason: expect.stringContaining("cannot transfer"),
    });
    expect((await op(object, "ana", "change.undo", { changeId: initial.body.data?.changeId })).body.ok).toBe(
      false,
    );
    expect(await inDb(object, (sql) => getCard(sql, cardId)?.placeId)).toBe("place-edge");
    expect((await op(object, "ana", "files.delete", { cardId, path })).body.ok).toBe(true);
    expect((await move("box")).body.ok).toBe(true);
  });

  it.each(["retained", "durable", "unknown"])(
    "keeps %s deployment evidence after a no-op teardown",
    async (source) => {
      const object = await seed();
      const cardId = "reader";
      const job: Job = {
        id: "ship",
        placeId: "first",
        cardId,
        kind: "deploy",
        caller: "ana",
        state: "succeeded",
        progress: null,
        summary: null,
        createdAt: Date.now(),
      };
      const remove: Job = {
        ...job,
        id: "remove",
        kind: "teardown",
        placeId: "second",
        createdAt: job.createdAt + 1,
      };
      await runInDurableObject(stub(object), async (instance, state) => {
        const sql = state.storage.sql;
        for (const id of ["first", "second", "third"])
          putCard(sql, legacyCard({ id, kind: "place", placeId: null, roomId: "team", body: {} }));
        putCard(
          sql,
          legacyCard({
            id: cardId,
            kind: "compose-app",
            placeId: "second",
            roomId: "team",
            body: { deploy: { activeRelease: "v1" } },
          }),
        );
        putPluginKv(sql, "deploy-env-fp", cardId, new TextEncoder().encode("fp").buffer);
        if (source === "retained") putJob(sql, job);
        if (source === "durable") recordDeployment(sql, job);
        expect(teardownProblem(sql, cardId, "second") === null).toBe(source === "unknown");
        expect(teardownProblem(sql, cardId, "second", remove.id, "v1") === null).toBe(source === "unknown");
        expect(teardownProblem(sql, cardId, "second", remove.id, "v2")).not.toBeNull();
        if (source === "unknown")
          expect(teardownProblem(sql, cardId, "second", remove.id)).toContain("deployment record remains");
        putJob(sql, remove);
        await instance.finishJob(remove);
        expect(getCard(sql, cardId)?.capabilities.workload?.config["deploy"]).toEqual({
          activeRelease: "v1",
        });
        expect(getPluginKv(sql, "deploy-env-fp", cardId)).not.toBeNull();
      });
      const move = (placeId: string) => op(object, "ana", "card.set_place", { cardId, placeId });
      expect((await move("third")).body.ok).toBe(false);
      expect((await move("first")).body.ok).toBe(source !== "unknown");
      if (source === "unknown") {
        await runInDurableObject(stub(object), async (instance, state) => {
          await instance.finishJob({ ...remove, progress: { removedRelease: "v1" } });
          expect(getPluginKv(state.storage.sql, "deploy-env-fp", cardId)).toBeNull();
        });
        expect((await move("third")).body.ok).toBe(true);
      }
    },
  );
  it("protects a mutable edge preview when its parent changes place", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putCard(sql, legacyCard({ id: "box", kind: "place", placeId: null, roomId: "team", body: {} }));
      putCard(sql, legacyCard({ id: "docs", kind: "site", placeId: null, roomId: "team", body: {} }));
    });
    const preview = () =>
      op(object, { ...people.ci, preview: true, oidcPr: 42 }, "deploy.preview_ensure", {
        cardId: "docs",
        pr: 42,
        hostname: "docs-pr-42.example.com",
      });
    expect((await preview()).body.ok).toBe(true);
    await runInDurableObject(stub(object), (instance, state) => {
      instance.bucket.objects.set("files/docs-pr-42/a.txt", { text: "old", contentType: "text/plain" });
      putCard(state.storage.sql, { ...getCard(state.storage.sql, "docs")!, placeId: "box" });
    });
    expect((await preview()).body.error?.message).toContain("cannot transfer");
    expect(await inDb(object, (sql) => getCard(sql, "docs-pr-42")?.placeId)).toBe("place-edge");
  });

  it("keeps release evidence after job expiry and refuses a preview refresh on a different machine", async () => {
    const object = await seed();
    const input = { cardId: "parent", pr: 42, hostname: "parent-pr-42.example.com" };
    const preview = () =>
      op(object, { ...people.ci, preview: true, oidcPr: 42 }, "deploy.preview_ensure", input);
    const cardId = "parent-pr-42";
    await inDb(object, (sql) => {
      for (const id of ["first", "second"])
        putCard(sql, legacyCard({ id, kind: "place", placeId: null, roomId: "team", body: {} }));
      putCard(
        sql,
        legacyCard({ id: "parent", kind: "compose-app", placeId: "first", roomId: "team", body: {} }),
      );
    });
    const created = await preview();
    expect(created.body.ok, JSON.stringify(created.body)).toBe(true);
    await inDb(object, (sql) => {
      recordDeployment(sql, {
        id: "ship",
        cardId,
        placeId: "first",
        caller: "ana",
        kind: "deploy",
        state: "succeeded",
        createdAt: 1,
        progress: null,
        summary: null,
      });
      putCard(sql, { ...getCard(sql, "parent")!, placeId: "second" });
    });
    const state = (await (await request(object, "ana", "/api/state")).json()) as V3State;
    expect(state.placements[cardId]).toEqual({ deployed: true, busy: false, lastDeploy: "first" });
    expect((await preview()).body.error?.message).toContain("cannot transfer");
    expect(await inDb(object, (sql) => getCard(sql, cardId)?.placeId)).toBe("first");
  });

  it("retains matching placement for viewers but hides a different invisible machine", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      for (const id of ["first", "second"])
        putCard(sql, legacyCard({ id, kind: "place", placeId: null, roomId: "owner", body: {} }));
      for (const id of ["matching", "other"]) {
        putCard(
          sql,
          legacyCard({
            id,
            kind: "compose-app",
            placeId: "first",
            roomId: "team",
            body: { deploy: { activeRelease: "v1" } },
          }),
        );
        putPluginKv(
          sql,
          "deploy-place",
          id,
          new TextEncoder().encode(id === "matching" ? "first" : "second").buffer,
        );
      }
      putWire(sql, wire("web-view", { who: "bob", level: "view" }));
    });
    const state = (await (await request(object, "bob", "/api/state")).json()) as V3State;
    expect(state.admin).toBe(false);
    expect(state.cards.some((c) => c.id === "first" || c.id === "second")).toBe(false);
    expect(state.placements["matching"]?.lastDeploy).toBe(HIDDEN_PLACE_ID);
    expect(state.placements["other"]?.lastDeploy).toBeNull();
  });

  it("protects recorded releases even without a recent Job", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      for (const id of ["first", "second"])
        putCard(sql, legacyCard({ id, kind: "place", placeId: null, roomId: "team", body: {} }));
      putCard(
        sql,
        legacyCard({
          id: "reader",
          kind: "compose-app",
          placeId: "first",
          roomId: "team",
          body: { deploy: { activeRelease: "v1" } },
        }),
      );
      putCard(sql, legacyCard({ id: "docs", kind: "site", placeId: null, roomId: "team", body: {} }));
      sql.exec(
        "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan) VALUES ('rev','docs','ana','req','{}','confirmed',1,?)",
        JSON.stringify({ placeId: "place-edge" }),
      );
      sql.exec("INSERT INTO site_heads(card_id,revision) VALUES ('docs','rev')");
    });
    for (const cardId of ["reader", "docs", "app"]) {
      const before = await inDb(object, (sql) => getCard(sql, cardId));
      expect(
        (await op(object, "ana", "card.set_place", { cardId, placeId: "second" })).body.error?.message,
      ).toContain("cannot transfer");
      expect(await inDb(object, (sql) => getCard(sql, cardId))).toEqual(before);
    }
  });

  it("protects deployed Compose through Undo and permits repair and placement after teardown", async () => {
    const object = await seed();
    const cardId = "reader";
    const move = (placeId: string) => op(object, "ana", "card.set_place", { cardId, placeId });
    const read = () => inDb(object, (sql) => getCard(sql, cardId));
    await inDb(object, (sql) => {
      for (const id of ["first", "second", "third"])
        putCard(sql, legacyCard({ id, kind: "place", placeId: null, roomId: "team", body: {} }));
      putCard(
        sql,
        legacyCard({ id: cardId, kind: "compose-app", placeId: "first", roomId: "team", body: {} }),
      );
    });
    const initial = await move("second");
    expect(initial.body.ok).toBe(true);
    const job: Job = {
      id: "ship",
      placeId: "second",
      cardId,
      kind: "deploy",
      caller: "ana",
      state: "running",
      progress: null,
      summary: null,
      createdAt: Date.now(),
    };
    await inDb(object, (sql) => putJob(sql, job));
    expect((await move("third")).body.error?.message).toContain("Wait");
    await inDb(object, (sql) => putJob(sql, { ...job, state: "succeeded" }));
    const before = await read();
    expect((await move("third")).body.error?.message).toContain("deploy");
    expect((await op(object, "ana", "change.undo", { changeId: initial.body.data?.changeId })).body.ok).toBe(
      false,
    );
    expect(await read()).toEqual(before);
    expect((await move("second")).body.ok).toBe(true);
    await inDb(object, (sql) => putCard(sql, { ...before!, placeId: "first" }));
    expect((await move("third")).body.ok).toBe(false);
    expect((await move("second")).body.ok).toBe(true);
    expect((await read())?.placeId).toBe("second");
    await inDb(object, (sql) =>
      putJob(sql, {
        ...job,
        id: "remove",
        kind: "teardown",
        state: "succeeded",
        createdAt: job.createdAt + 1,
      }),
    );
    expect((await move("third")).body.ok).toBe(true);
  });

  it("protects a background service without a tunnel and permits recovery and placement after removal", async () => {
    const object = await seed();
    const cardId = "worker-bot";
    const move = (placeId: string) => op(object, "ana", "card.set_place", { cardId, placeId });
    const read = () => inDb(object, (sql) => getCard(sql, cardId));
    const placements = async () =>
      ((await (await request(object, "ana", "/api/state")).json()) as V3State).placements[cardId];
    await inDb(object, (sql) => {
      for (const id of ["first", "second", "third"])
        putCard(sql, legacyCard({ id, kind: "place", placeId: null, roomId: "team", body: {} }));
      // No port and no hostnames: the machine reports no tunnel for it.
      putCard(sql, {
        ...legacyCard({ id: cardId, kind: "site", placeId: "first", roomId: "team", body: {} }),
        capabilities: { workload: { version: 1, config: { driver: "service" }, grantedBy: null } },
      });
    });
    // Initial placement: nothing was deployed yet.
    const initial = await move("second");
    expect(initial.body.ok).toBe(true);
    const publish: Job = {
      id: "publish",
      placeId: "second",
      cardId,
      kind: "session",
      caller: "ana",
      state: "queued",
      progress: null,
      summary: "service.publish",
      createdAt: Date.now(),
    };
    // A queued Session (its Pass is not redeemed yet) and a running apply both hold the place.
    await inDb(object, (sql) => putJob(sql, publish));
    expect((await move("third")).body.error?.message).toContain("Wait");
    // Losing the confirmation reserves the machine without asserting a deployment.
    await runInDurableObject(stub(object), async (instance, state) => {
      const lost = { ...publish, state: "lost" as const, endedAt: Date.now() };
      putJob(state.storage.sql, lost);
      await instance.finishJob(lost);
      expect(getPluginKv(state.storage.sql, "service-place", cardId)).toBeNull();
    });
    expect(await placements()).toEqual({ deployed: false, busy: false, lastDeploy: null, unconfirmed: true });
    expect((await move("third")).body.error?.message).toContain("not confirmed");
    const apply: Job = { ...publish, id: "apply", kind: "deploy", summary: null, state: "running" };
    await inDb(object, (sql) => putJob(sql, apply));
    expect((await move("third")).body.error?.message).toContain("Wait");
    await runInDurableObject(stub(object), async (instance, state) => {
      const done = { ...apply, state: "succeeded" as const, endedAt: Date.now() };
      putJob(state.storage.sql, done);
      await instance.finishJob(done);
      // The Job table expires, so only the durable record carries the evidence.
      state.storage.sql.exec("DELETE FROM jobs WHERE card_id=?", cardId);
      // Service drift stays out of the Compose fingerprint.
      expect(getPluginKv(state.storage.sql, "deploy-env-fp", cardId)).toBeNull();
    });
    expect(await placements()).toEqual({ deployed: true, busy: false, lastDeploy: "second" });
    const before = await read();
    expect((await move("third")).body.error?.message).toContain("cannot transfer");
    expect((await op(object, "ana", "change.undo", { changeId: initial.body.data?.changeId })).body.ok).toBe(
      false,
    );
    expect(await read()).toEqual(before);

    // A failed replacement keeps the record of the running service.
    await runInDurableObject(stub(object), async (instance, state) => {
      const failed = { ...apply, id: "replace", state: "failed" as const, endedAt: Date.now() };
      putJob(state.storage.sql, failed);
      await instance.finishJob(failed);
    });
    expect((await placements())?.lastDeploy).toBe("second");

    // A configured place that drifted from the record can be restored, but not moved further.
    await inDb(object, (sql) => putCard(sql, { ...before!, placeId: "first" }));
    expect((await move("third")).body.ok).toBe(false);
    // A removal on another machine proves nothing and keeps the record.
    await runInDurableObject(stub(object), async (instance, state) => {
      const sql = state.storage.sql;
      expect(teardownProblem(sql, cardId, "first")).toContain("Restore the recorded place");
      const elsewhere: Job = {
        ...apply,
        id: "remove-first",
        kind: "teardown",
        placeId: "first",
        state: "succeeded",
      };
      putJob(sql, elsewhere);
      expect(recordDeployment(sql, elsewhere)).toBe(false);
      await instance.finishJob(elsewhere);
      sql.exec("DELETE FROM jobs WHERE card_id=?", cardId);
    });
    expect((await placements())?.lastDeploy).toBe("second");
    expect((await move("second")).body.ok).toBe(true);
    expect((await read())?.placeId).toBe("second");
    await runInDurableObject(stub(object), async (instance, state) => {
      const sql = state.storage.sql;
      expect(teardownProblem(sql, cardId, "second")).toBeNull();
      const removed: Job = { ...apply, id: "remove", kind: "teardown", state: "succeeded" };
      putJob(sql, removed);
      await instance.finishJob(removed);
      expect(getPluginKv(sql, "service-place", cardId)).toBeNull();
    });
    expect((await move("third")).body.ok).toBe(true);
    await inDb(object, (sql) => {
      putJob(sql, { ...apply, id: "orphan", placeId: "third", summary: "service.apply" });
      putJob(sql, { ...publish, id: "still-live", placeId: "third", state: "running" });
      recoverServiceCalls(sql, Date.now());
      expect(store.getJob(sql, "orphan")?.state).toBe("lost");
      expect(store.getJob(sql, "still-live")?.state).toBe("running");
      sql.exec("DELETE FROM jobs WHERE card_id=?", cardId);
      expect(teardownProblem(sql, cardId, "second")).toContain("where the service was started");
    });
    expect((await move("second")).body.error?.message).toContain("not confirmed");
    await inDb(object, (sql) => {
      recordDeployment(sql, {
        ...apply,
        id: "cleanup",
        placeId: "third",
        kind: "teardown",
        state: "succeeded",
      });
    });
    expect((await move("second")).body.ok).toBe(true);
  });

  it("records a verified service publish Session and keeps other drivers' Sessions out", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), async (instance, state) => {
      const sql = state.storage.sql;
      putCard(sql, legacyCard({ id: "box", kind: "place", placeId: null, roomId: "team", body: {} }));
      putCard(sql, {
        ...legacyCard({ id: "svc", kind: "site", placeId: "box", roomId: "team", body: {} }),
        capabilities: { workload: { version: 1, config: { driver: "service" }, grantedBy: null } },
      });
      putCard(sql, legacyCard({ id: "app", kind: "compose-app", placeId: "box", roomId: "team", body: {} }));
      const base: Job = {
        id: "svc-publish",
        placeId: "box",
        cardId: "svc",
        kind: "session",
        caller: "ana",
        state: "succeeded",
        progress: null,
        summary: "service.publish",
        createdAt: Date.now(),
      };
      // Another Session of a service card, such as a shell, is no deployment.
      const other = { ...base, id: "svc-other", summary: "exec.ssh" };
      putJob(sql, other);
      await instance.finishJob(other);
      expect(getPluginKv(sql, "service-place", "svc")).toBeNull();
      // A Compose card never reads the service record or a service Session.
      const compose = { ...base, id: "app-publish", cardId: "app" };
      putJob(sql, compose);
      await instance.finishJob(compose);
      expect(getPluginKv(sql, "deploy-place", "app")).toBeNull();
      expect(getPluginKv(sql, "service-place", "app")).toBeNull();
      expect(placements(sql, [getCard(sql, "app")!]).get("app")).toBeUndefined();
      putJob(sql, base);
      await instance.finishJob(base);
      expect(new TextDecoder().decode(getPluginKv(sql, "service-place", "svc")!)).toBe("box");
    });
  });
  it("moves a site between place-edge and a machine, never a Worker to a machine, and never a site that holds data", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putCard(sql, legacyCard({ id: "box", kind: "place", placeId: null, roomId: "team", body: {} }));
      putCard(sql, legacyCard({ id: "docs", kind: "site", placeId: null, roomId: "team", body: {} }));
      putCard(
        sql,
        legacyCard({ id: "live", kind: "site", placeId: null, roomId: "team", body: { active: {} } }),
      );
    });
    const move = (cardId: string, placeId: string, who: Who = "ana") =>
      op(object, who, "card.set_place", { cardId, placeId });
    const placeOf = (cardId: string) => inDb(object, (sql) => getCard(sql, cardId)?.placeId);
    expect((await move("docs", "box", "bob")).body.error?.code).toBe("refused");
    const moved = await move("docs", "box");
    expect(moved.body.ok).toBe(true);
    expect(await placeOf("docs")).toBe("box");
    const back = await move("docs", "place-edge");
    expect(back.body.ok).toBe(true);
    expect(await placeOf("docs")).toBe("place-edge");
    // Undo moves it back.
    expect((await op(object, "ana", "change.undo", { changeId: back.body.data?.changeId })).body.ok).toBe(
      true,
    );
    expect(await placeOf("docs")).toBe("box");
    expect((await move("worker", "box")).body.error?.code).toBe("invalid");
    const live = await move("live", "box");
    expect([live.body.error?.code, live.body.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("site.export"),
    ]);
    expect((await move("box", "place-edge")).body.error?.code).toBe("invalid");
  });
});

describe("card.set_capability", () => {
  it("accepts a retained primary apex on the same Site and refuses a new claim after removal", async () => {
    const current = await seed();
    await runInDurableObject(stub(current), (instance, state) => {
      instance.offlineZones = true;
      putCard(
        state.storage.sql,
        legacyCard({
          id: "site",
          kind: "site",
          roomId: "lab",
          placeId: null,
          body: { hostname: "example.com" },
        }),
      );
    });
    expect((await setConfig(current, "ana", "site", { file: "index.html" })).body).toMatchObject({
      ok: true,
    });
    expect((await setConfig(current, "ana", "site", { hostname: null })).body.ok).toBe(true);
    expect((await setConfig(current, "ana", "site", { hostname: "example.com" })).body.error?.code).toBe(
      "refused",
    );
  });
  it("uses configured addresses and zones for Sites even without reconciliation", async () => {
    const current = await seed();
    await runInDurableObject(stub(current), (instance) => {
      instance.offlineZones = true;
    });
    for (const hostname of [
      "pages.example.com",
      "files.example.com",
      "previous.example.com",
      "outside.test",
      "example.com",
      "demo.example.com",
      "extra.org",
    ]) {
      const workload = { driver: "site", hostname, file: "site.txt" };
      const allowed = hostname === "demo.example.com" || hostname === "extra.org";
      const changed = await setConfig(current, "ana", "site", workload);
      expect(changed.body.ok, hostname).toBe(allowed);
      if (!allowed) {
        const created = await op(current, "ana", "card.create", {
          name: "Test",
          roomId: "private",
          placeId: null,
          capabilities: { workload },
        });
        expect(created.body.error?.code, hostname).toBe("refused");
      }
    }
  });
  it("keeps installation and session addresses out of Site creation and changes", async () => {
    const current = await seed();
    for (const hostname of ["KIT.example.com", "kitshn-s-office.example.com"]) {
      const workload = { driver: "site", hostname, file: "site.txt" };
      const created = await op(current, "ana", "card.create", {
        name: "Lunch",
        roomId: "private",
        placeId: null,
        capabilities: { workload },
      });
      const changed = await setConfig(current, "ana", "site", workload);
      for (const result of [created, changed]) {
        expect(result.body.error?.code).toBe("refused");
        expect(result.body.error?.message).toMatch(/reserved host|session host/);
      }
    }
  });
  it("never takes or shares a hostname that another card holds, whatever the caller holds (H6)", async () => {
    const object = await seed();
    // Ana owns the top Room, so she holds every zone and controls every card, and still cannot take app.example.com.
    const taken = await setConfig(object, "ana", "site", {
      driver: "site",
      file: "site.txt",
      hostname: "APP.example.com",
    });
    expect([taken.status, taken.body.error?.message]).toEqual([
      403,
      "Hostname app.example.com is already in use. The card app.txt (app) holds it.",
    ]);
    const created = await op(object, "ana", "card.create", {
      kind: "site",
      roomId: "team",
      placeId: null,
      body: { hostname: "app.example.com" },
    });
    expect(created.body.error?.message).toBe(
      "Hostname app.example.com is already in use. The card app.txt (app) holds it.",
    );
    // The card that holds it keeps it, and a free hostname goes through.
    expect((await setConfig(object, "ana", "app", { hostname: "app.example.com" })).body.ok).toBe(true);
    expect(
      (
        await setConfig(object, "ana", "site", {
          driver: "site",
          file: "site.txt",
          hostname: "site.example.com",
        })
      ).body.ok,
    ).toBe(true);
  });

  it("changes the config of a workload, never its driver", async () => {
    const object = await seed();
    const set = (config: JsonObject) =>
      op(object, "ana", "card.set_capability", { cardId: "app", capability: "workload", config });
    expect((await set({ driver: "site", file: "app.txt", hostname: "app.example.com" })).body.ok).toBe(true);
    const changed = await set({ driver: "compose", project: "app" });
    expect([changed.body.error?.code, changed.body.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("remove its workload before you give it another driver"),
    ]);
    expect(await inDb(object, (sql) => getCard(sql, "app")?.capabilities.workload?.config["driver"])).toBe(
      "site",
    );
  });

  it("puts a site or Worker added to a card with no place on place-edge, and refuses a machine driver there", async () => {
    const object = await seed();
    const set = (config: JsonObject) =>
      op(object, "ana", "card.set_capability", { cardId: "vault", capability: "workload", config });
    const compose = await set({ driver: "compose", project: "vault" });
    expect([compose.body.error?.code, compose.body.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("needs a place"),
    ]);
    expect((await set({ driver: "site", file: "vault.txt" })).body.ok).toBe(true);
    expect(await inDb(object, (sql) => getCard(sql, "vault")?.placeId)).toBe("place-edge");
  });

  it("removes a capability that card.set_capability sets, and never one that has its own op", async () => {
    const object = await seed();
    const remove = (capability: string) =>
      op(object, "ana", "card.remove_capability", { cardId: "vault", capability });
    expect((await remove("values_meta")).body.ok).toBe(true);
    expect(await inDb(object, (sql) => getCard(sql, "vault")?.capabilities.values_meta)).toBeUndefined();
    const owned = await remove("actions");
    expect([owned.body.error?.code, owned.body.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("comes from actions.*"),
    ]);
  });
});

describe("key names of a card", () => {
  it("shows a viewer with a Wire for one key only that key name, in /api/state and state.read", async () => {
    const object = await seed();
    const keys = { TOKEN: { allowInPreviews: false }, OTHER: { allowInPreviews: true } };
    expect(
      (
        await op(object, "ana", "card.set_capability", {
          cardId: "vault",
          capability: "values_meta",
          config: { keys },
        })
      ).body.ok,
    ).toBe(true);
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-bob-token", {
          targetKind: "card",
          targetId: "vault",
          who: "bob",
          ops: ["secrets.read.TOKEN"],
        }),
      ),
    );
    const keysIn = (
      cards: readonly { id: string; capabilities: { values_meta?: { config: JsonObject } } }[],
    ) => cards.find((card) => card.id === "vault")?.capabilities.values_meta?.config["keys"];
    const state = async (who: Who) => (await (await request(object, who, "/api/state")).json()) as V3State;
    const read = async (who: Who) =>
      (await op(object, who, "state.read", {})).body.data as unknown as StateSummary;
    expect(keysIn((await state("bob")).cards)).toEqual({ TOKEN: { allowInPreviews: false } });
    expect(keysIn((await read("bob")).cards)).toEqual({ TOKEN: { allowInPreviews: false } });
    // A reader of the whole map, and a lister of the card, see every key name.
    expect(keysIn((await state("ana")).cards)).toEqual(keys);
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-bob-token", {
          targetKind: "card",
          targetId: "vault",
          who: "bob",
          ops: ["secrets.read.TOKEN", "secrets.list"],
        }),
      ),
    );
    expect(keysIn((await read("bob")).cards)).toEqual(keys);
  });
});

describe("room.delete and card.delete", () => {
  const undo = async (object: string, change: { body: OpAnswer }) =>
    (await op(object, "ana", "change.undo", { changeId: change.body.data?.changeId })).body.ok;

  it("dismantles an empty Folder with its Wires, refuses a Room that holds cards or Folders, and undoes", async () => {
    const object = await seed();
    const folder = await op(object, "ana", "room.create", { name: "F", parentRoomId: "team" });
    const folderId = String(folder.body.data?.roomId);
    await inDb(object, (sql) =>
      putWire(sql, wire("w-folder", { targetId: folderId, who: "bob", level: "view" })),
    );
    expect((await op(object, "ana", "room.delete", { roomId: "team" })).body.error?.message).toContain(
      "holds cards",
    );
    await inDb(object, (sql) => {
      for (const id of ["app", "vault", "worker"]) {
        const card = getCard(sql, id);
        if (card !== null) putCard(sql, { ...card, roomId: "lab" });
      }
    });
    expect((await op(object, "ana", "room.delete", { roomId: "team" })).body.error?.message).toContain(
      "holds folders",
    );
    expect((await op(object, "bob", "room.delete", { roomId: folderId })).body.error?.code).toBe("refused");
    expect((await op(object, "ana", "room.delete", { roomId: "private" })).body.error?.code).toBe("invalid");

    const deleted = await op(object, "ana", "room.delete", { roomId: folderId });
    expect(deleted.body.ok).toBe(true);
    expect(await inDb(object, (sql) => [getRoom(sql, folderId), getWire(sql, "w-folder")])).toEqual([
      null,
      null,
    ]);
    expect(await undo(object, deleted)).toBe(true);
    expect(await inDb(object, (sql) => getRoom(sql, folderId))).toMatchObject({ parentRoomId: "team" });
    expect(await inDb(object, (sql) => getWire(sql, "w-folder"))).toMatchObject({ who: "bob" });
  });

  it("drops the cached site metadata and favicon of a card that card.delete or the Undo of card.create removes", async () => {
    const object = await seed();
    await putSiteCache(object, "app");
    expect((await siteCache(object, "app")).every((row) => row !== null)).toBe(true);
    const deleted = await op(object, "ana", "card.delete", { cardId: "app" });
    expect(deleted.body.ok).toBe(true);
    expect(await siteCache(object, "app")).toEqual([null, null]);
    // The cache is not part of the Undo patch: the card comes back and fetches its metadata again.
    expect(await undo(object, deleted)).toBe(true);
    expect(await inDb(object, (sql) => getCard(sql, "app"))).toMatchObject({
      capabilities: { workload: { config: { driver: "site" } } },
    });
    expect(await siteCache(object, "app")).toEqual([null, null]);

    const created = await op(object, "ana", "card.create", {
      kind: "file",
      roomId: "team",
      placeId: null,
      body: { hostname: "new.example.com" },
    });
    const cardId = String(created.body.data?.cardId);
    await putSiteCache(object, cardId);
    expect(await undo(object, created)).toBe(true);
    expect(await inDb(object, (sql) => getCard(sql, cardId))).toBeNull();
    expect(await siteCache(object, cardId)).toEqual([null, null]);
  });

  it("deletes a card with its Wires and undoes it; refuses admin, a busy place and a store with keys", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-app", { targetKind: "card", targetId: "app", who: "bob", level: "view" })),
    );
    const deleted = await op(object, "ana", "card.delete", { cardId: "app" });
    expect(deleted.body.ok).toBe(true);
    expect(await inDb(object, (sql) => [getCard(sql, "app"), getWire(sql, "w-app")])).toEqual([null, null]);
    expect(await undo(object, deleted)).toBe(true);
    expect(await inDb(object, (sql) => getCard(sql, "app"))).toMatchObject({
      roomId: "team",
      capabilities: { workload: { config: { driver: "site" } } },
    });
    expect(await inDb(object, (sql) => getWire(sql, "w-app"))).toMatchObject({ who: "bob" });

    const code = async (cardId: string, who: Who = "ana") =>
      (await op(object, who, "card.delete", { cardId })).body.error?.code;
    expect(await code("app", "bob")).toBe("refused");
    expect(await code("gone")).toBe("not-found");
    await inDb(object, (sql) => {
      putCard(sql, legacyCard({ id: "vps", kind: "place", placeId: null, roomId: "team", body: {} }));
      putCard(
        sql,
        legacyCard({
          id: "job",
          kind: "compose-app",
          placeId: "vps",
          roomId: "team",
          body: {},
        }),
      );
    });
    expect(await code("vps")).toBe("invalid");
    expect(
      (
        await op(object, "ana", "secrets.set", {
          cardId: "vault",
          key: "TOKEN",
          value: "s3cret",
          preview: false,
        })
      ).body.ok,
    ).toBe(true);
    expect(await code("vault")).toBe("invalid");
  });
});

describe("service token ids", () => {
  it("names a token leaf's service token in Access policies and keeps it across a rename", async () => {
    const object = await seed();
    const agent = { memberId: "agent", kind: "leaf", verifier: "token", externalId: "agent.access" };
    expect(
      (await op(object, "ana", "member.set", { ...agent, name: "agent", serviceTokenId: "tok-agent" })).body
        .ok,
    ).toBe(true);
    expect((await op(object, "ana", "member.set", { ...agent, name: "Agent" })).body.ok).toBe(true);
    expect(await inDb(object, (sql) => getMember(sql, "agent")?.body)).toEqual({
      name: "Agent",
      serviceTokenId: "tok-agent",
    });
    expect(
      (
        await op(object, "ana", "member.set", {
          memberId: "bob",
          name: "bob",
          kind: "leaf",
          verifier: "person",
          externalId: "bob@example.com",
          serviceTokenId: "tok-bob",
        })
      ).body.error?.code,
    ).toBe("invalid");

    // `asks` Wires never reach Access, so the agent needs a direct Wire on the exposed card.
    const wired = await op(object, "ana", "wire.set", {
      ...timedWire(Date.now() + HOUR),
      endsAt: null,
      targetKind: "card",
      targetId: "app",
      who: "agent",
    });
    expect(wired.body.ok).toBe(true);
    await until(async () => (await cfCalls(object)).length > 0);
    await settled(object);
    const policy = await runInDurableObject(stub(object), (instance) =>
      instance.cf.calls.findLast((call) => call.op === "put" && call.key === "app:tokens"),
    );
    expect(policy).toMatchObject({ body: { include: [{ service_token: { token_id: "tok-agent" } }] } });
  });
});

describe("/mcp", () => {
  const rpc = async (object: string, who: Who, message: object) =>
    (await (
      await request(object, who, "/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", ...message }),
      })
    ).json()) as { result?: Record<string, unknown>; error?: { code: number } };

  it("lists every kernel op and plugin call op as a tool with an object input schema", async () => {
    const object = await seed();
    const { result } = await rpc(object, "agent", { id: 1, method: "tools/list" });
    const tools = result?.tools as { name: string; inputSchema: { type: string } }[];
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([...opNames, "secrets.read", "secrets.set", "cf-app.deploy"]),
    );
    // A raw body needs HTTP, so the upload is not a tool.
    expect(names).not.toContain("files.publish");
    for (const tool of tools) expect(tool.inputSchema.type).toBe("object");
  });

  it("adds the ops that take a file only for a client that asks for them, and never runs one as a tool (#801)", async () => {
    const object = await seed();
    const list = async (params?: object) =>
      (await rpc(object, "agent", { id: 1, method: "tools/list", params })).result?.tools as {
        name: string;
        description: string;
        inputSchema: { type: string };
        _meta?: object;
      }[];
    const tools = await list();
    // Another request also carries `_meta`, such as a progress token.
    expect(await list({ _meta: { progressToken: 1 } })).toEqual(tools);
    const ops = await list({ _meta: { "kitshn.com/raw-body": true } });
    expect(ops.slice(0, tools.length)).toEqual(tools);
    const files = ops.slice(tools.length);
    expect(files.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["files.publish", "release.upload", "cf-app.assets_upload"]),
    );
    for (const { name, description, inputSchema, _meta } of files) {
      expect(description).toContain(`kitshn op ${name} --body <file>`);
      expect([inputSchema.type, _meta]).toEqual(["object", { "kitshn.com/raw-body": true }]);
    }
    const call = await rpc(object, "agent", {
      id: 2,
      method: "tools/call",
      params: { name: "files.publish", arguments: { cardId: "app" } },
    });
    expect(call.error?.code).toBe(-32602);
  });

  it("describes each tool and marks reads from the op definition", async () => {
    const object = await seed();
    const { result } = await rpc(object, "agent", { id: 1, method: "tools/list" });
    const tools = result?.tools as {
      name: string;
      description: string;
      annotations: { readOnlyHint: boolean; destructiveHint: boolean };
    }[];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const tool of tools) expect(tool.description, tool.name).not.toBe("");
    expect(byName.get("ask.read")?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get("state.read")?.annotations.readOnlyHint).toBe(true);
    expect(byName.get("card.delete")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(byName.get("secrets.set")?.annotations.readOnlyHint).toBe(false);
  });

  it("advertises passive support only on scoped reads, without running a tool", async () => {
    const object = await seed();
    const { result } = await rpc(object, "agent", { id: 1, method: "tools/list" });
    const tools = result?.tools as { name: string; _meta?: Record<string, unknown> }[];
    expect(
      tools
        .filter((tool) => tool._meta?.["kitshn.com/passive"] === 1)
        .sort((a, b) => a.name.localeCompare(b.name)),
    ).toMatchObject([
      { name: "secrets.names", inputSchema: { properties: { _passive: { enum: [true] } } } },
      { name: "state.access" },
      { name: "state.file_destination" },
      { name: "state.read", inputSchema: { properties: { _passive: { enum: [true] } } } },
      { name: "state.readiness", inputSchema: { properties: { _passive: { enum: [true] } } } },
    ]);
  });

  it("checks readiness under the same identity over HTTP and MCP without changing the graph", async () => {
    const object = await seed();
    const args = { _passive: true, call: { op: "wire.set", input: { ...share("app"), who: "bob" } } };
    const before = () =>
      inDb(object, (sql) =>
        ["asks", "wires", "jobs", "changes", "members"].map(
          (table) => sql.exec("SELECT COUNT(*) as n FROM " + table).one().n,
        ),
      );
    const snapshot = await before();
    const http = await op(object, "ana", "state.readiness", args);
    expect(http.body.data).toMatchObject({ decision: "ready", reason: "direct", observedAt: null });
    const result = await rpc(object, "ana", {
      id: 3,
      method: "tools/call",
      params: { name: "state.readiness", arguments: args },
    });
    expect(result.result).toMatchObject({
      isError: false,
      structuredContent: { ok: true, data: { ...http.body.data, checkedAt: expect.any(Number) } },
    });
    expect(await before()).toEqual(snapshot);
    const hidden = await op(object, "bob", "state.readiness", args);
    expect(hidden.body.data).toMatchObject({ decision: "unavailable" });
    expect((await op(object, "ana", "wire.set", args.call.input)).body.ok).toBe(true);
  });

  it("recovers a tool command through HTTP and rejects a changed intention", async () => {
    const object = await seed();
    const create = (name: string) =>
      rpc(object, "ana", {
        id: 3,
        method: "tools/call",
        params: { name: "room.create", arguments: { name, parentRoomId: "team", _requestId: "mcp-create" } },
      });
    const first = await create("Research");
    expect(first.result?.["isError"]).toBe(false);
    expect((await create("Research")).result).toEqual(first.result);
    const status = await op(object, "ana", "command.status", { requestId: "mcp-create" });
    expect(status.body.data).toMatchObject({ op: "room.create", outcome: "confirmed" });
    expect((await create("Other")).result).toMatchObject({ isError: true });
  });

  it("answers an Ask with its link and passes _intent and _duration to the approver", async () => {
    const object = await seed();
    const asked = await rpc(object, "agent", {
      id: 4,
      method: "tools/call",
      params: {
        name: "card.set_data",
        arguments: { cardId: "app", notes: "x", _intent: "launch day", _duration: "1h" },
      },
    });
    const content = asked.result?.["structuredContent"] as { askId: string; askUrl: string; state: string };
    expect(asked.result?.["isError"]).toBe(false);
    expect(content).toMatchObject({ ok: false, state: "pending" });
    expect(content.askUrl).toBe(`https://kit.example.com/ask/${content.askId}`);
    const read = await op(object, "ana", "ask.read", { askId: content.askId });
    expect(read.body.data).toMatchObject({
      state: "pending",
      intent: "launch day",
      requestedDuration: "1h",
      askUrl: content.askUrl,
    });
  });

  it("calls a plugin op through the same rule as /op", async () => {
    const object = await seed();
    const call = (who: Who, name: string, args: object) =>
      rpc(object, who, { id: 3, method: "tools/call", params: { name, arguments: args } });
    await op(object, "ana", "secrets.set", { cardId: "vault", key: "TOKEN", value: "abc", preview: false });
    const read = await call("ana", "secrets.read", { cardId: "vault", key: "TOKEN" });
    expect(read.result).toMatchObject({
      isError: false,
      structuredContent: { ok: true, data: { value: "abc" } },
    });
    const refused = await call("bob", "secrets.read", { cardId: "vault", key: "TOKEN" });
    expect(refused.result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "refused" } },
    });
    expect((await call("ana", "files.publish", {})).error?.code).toBe(-32602);
  });

  it("calls ops through the same rule as /op", async () => {
    const object = await seed();
    const call = (who: Who, name: string, args: object) =>
      rpc(object, who, { id: 2, method: "tools/call", params: { name, arguments: args } });
    const ran = await call("ana", "card.set_data", { cardId: "app", notes: "x" });
    expect(ran.result).toMatchObject({ isError: false, structuredContent: { ok: true } });
    const asked = await call("agent", "card.set_data", { cardId: "app", notes: "y" });
    expect(asked.result).toMatchObject({
      isError: false,
      structuredContent: { ok: false, askId: expect.any(String) },
    });
    // MCP has no passkey route, so a passkey Wire never covers it.
    const passkey = await call("bob", "card.set_data", { cardId: "site", notes: "x" });
    expect(passkey.result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "passkey", message: expect.stringContaining("in the browser") } },
    });
    expect((await call("ana", "card.nope", {})).error?.code).toBe(-32602);
  });
});

describe("raw upload approval boundary", () => {
  for (const { name, input, original, replacement, result } of [
    {
      name: "files.publish",
      input: { cardId: "app", path: null, contentType: "text/plain" },
      original: "first",
      replacement: "other",
      result: { key: "files/app/app.txt" },
    },
    {
      name: "cf-app.assets_upload",
      input: { cardId: "worker", jwt: "fixture", contentType: "multipart/form-data; boundary=test" },
      original: '--test\r\nContent-Disposition: form-data; name="asset"\r\n\r\nYQ==\r\n--test--\r\n',
      replacement: '--test\r\nContent-Disposition: form-data; name="asset"\r\n\r\nYg==\r\n--test--\r\n',
      result: { jwt: null },
    },
  ]) {
    const upload = async (object: string, who: Who, body: string) => {
      const response = await request(object, who, "/op/" + name, {
        method: "POST",
        headers: { [INPUT_HEADER]: JSON.stringify(input) },
        body,
      });
      return response.json<OpAnswer>();
    };

    it(name + " offers proof only if it unlocks direct upload", async () => {
      const object = await seed();
      const grant = (asks: string | null) =>
        inDb(object, (sql) =>
          putWire(sql, wire("proof", { who: "bob", needsPasskey: true, asks, ops: [name] })),
        );
      await grant("ana");
      expect(await upload(object, "bob", original)).toMatchObject({
        ok: false,
        error: { code: "refused", message: expect.stringContaining("uploaded bytes") },
      });
      await grant(null);
      expect(await upload(object, "bob", original)).toMatchObject({ ok: false, error: { code: "passkey" } });
    });

    it(name + " accepts directly permitted uploads", async () => {
      const object = await seed();
      expect(await upload(object, "ana", original)).toMatchObject({ ok: true, data: result });
    });

    it(name + " refuses before creating an Ask for bytes it cannot bind", async () => {
      const object = await seed();
      const first = await upload(object, "agent", original);
      expect(first).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(first.askId).toBeUndefined();
      if (name === "files.publish")
        expect(
          await runInDurableObject(
            stub(object),
            (instance) => instance.bucket.objects.get("files/app/app.txt")?.text,
          ),
        ).toBeUndefined();
    });

    const legacyAsk = (object: string, approved: boolean) =>
      runInDurableObject(stub(object), async (_, { storage }) => {
        const { sql } = storage;
        const graph = loadGraph(sql);
        const requirement = {
          targetKind: "card",
          targetId: input.cardId as CardId,
          level: "control",
          op: name,
        } as const;
        const requirements = [requirement];
        const text = requirementsText(name, requirements);
        const hash = await askBinding(await askBindingKey(sql, TEST_MASTER_KEY), text, input);
        const now = Date.now();
        const { result } = createAsk(
          storage,
          graph,
          {
            memberId: "agent" as MemberId,
            passkey: false,
            preview: false,
            ask: NO_ASK_HINT,
            plugin: null,
          },
          {
            op: name,
            text,
            hash,
            after: BY_CALL,
            requirements,
            pending: [{ requirement, approvers: ["ana" as MemberId] }],
          },
          now,
        );
        if (result.ok || !("askId" in result)) throw new Error("Expected a legacy Ask");
        if (!approved) return result.askId;
        const ask = store.decideAsk(sql, result.askId, "approved")!;
        const answer = {
          by: "ana",
          duration: "once",
          targetScope: "card",
          opScope: "op",
          requirements,
        } as const;
        recordAnswer(sql, result.askId, {
          ...answer,
          review: reviewKey(graph, ask, decodeSpec(ask.spec), now, answer),
        });
        return result.askId;
      });

    it(name + " refuses a one-time answer to an old pending Ask but allows denial", async () => {
      const object = await seed();
      const askId = await legacyAsk(object, false);
      const read = async () => (await op(object, "agent", "ask.read", { askId })).body.data;
      expect(await read()).toMatchObject({
        state: "pending",
        nextAction: { kind: "verify", reason: "unbound" },
      });
      const answer = await op(object, "ana", "ask.answer", {
        askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      });
      expect(answer.body).toMatchObject({ ok: false, error: { code: "refused" } });
      expect(await read()).toMatchObject({ state: "pending", used: false });
      expect((await op(object, "ana", "ask.answer", { askId, answer: "deny" })).body.ok).toBe(true);
      expect(await read()).toMatchObject({ state: "denied" });
    });

    it(name + " neither recommends nor spends a legacy metadata-only approval", async () => {
      const object = await seed();
      const askId = await legacyAsk(object, true);
      const read = async () => (await op(object, "agent", "ask.read", { askId })).body.data;
      expect.soft(await read()).toMatchObject({
        state: "approved",
        used: false,
        nextAction: { kind: "verify", reason: "unbound" },
      });
      expect.soft((await upload(object, "agent", replacement)).ok).toBe(false);
      expect(await read()).toMatchObject({ used: false });
    });
  }
});

describe("ordinary file first publication", () => {
  const digest = async (text: string) =>
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), (x) =>
      x.toString(16).padStart(2, "0"),
    ).join("");
  const destination = async (object: string, who: Who, cardId = "app") =>
    (await op(object, who, "state.file_destination", { _passive: true, cardId })).body;
  const publish = async (object: string, who: Who, body: string, input: Record<string, unknown>) =>
    (
      await request(object, who, "/op/files.publish", {
        method: "POST",
        headers: { [INPUT_HEADER]: JSON.stringify({ cardId: "app", contentType: "text/plain", ...input }) },
        body,
      })
    ).json<OpAnswer>();
  const approve = (object: string, askId: string | undefined) =>
    op(object, "ana", "ask.answer", {
      askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    });
  const served = (object: string, hostname = "app.example.com") =>
    inDb(object, (sql) =>
      resolveContent(sql, { kind: "host", hostname, pathname: "/app.txt" }, { login: null, now: Date.now() }),
    );
  const stored = (object: string, key = "files/app/app.txt") =>
    runInDurableObject(stub(object), (instance) => instance.bucket.objects.get(key)?.text);
  const activeKey = async (object: string) => {
    const answer = await served(object);
    if (answer.kind !== "objects") throw new Error("Missing active file");
    const key = answer.keys[0]!;
    expect(key).toMatch(/^site-files\/app\//);
    return key;
  };
  async function publicFile() {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("public", { who: "everyone", targetKind: "card", targetId: "app", level: "view" })),
    );
    return object;
  }
  async function replacementFor(object: string, who: Who, text: string) {
    const view = await destination(object, who);
    return {
      view,
      replacement: {
        expectedRevision: view.data?.revision,
        binding: view.data?.binding,
        size: new TextEncoder().encode(text).length,
        sha256: await digest(text),
      },
    };
  }

  it("binds an approved first version to its bytes, destination and revision", async () => {
    const object = await publicFile();
    const { view, replacement } = await replacementFor(object, "agent", "report");
    expect(view).toEqual({
      ok: true,
      data: {
        kind: "ordinary",
        cardId: "app",
        revision: 0,
        binding: expect.stringMatching(/^[0-9a-f]{64}$/),
        address: "https://app.example.com/app.txt",
      },
    });
    expect((await destination(object, "ana")).data?.binding).not.toEqual(view.data?.binding);
    const ask = async () => {
      const answer = await publish(object, "agent", "report", { replacement });
      expect(answer.askId, JSON.stringify(answer)).toBeTruthy();
      const read = (await op(object, "ana", "ask.read", { askId: answer.askId })).body.data;
      expect(read?.requestedDuration).toBe("once");
      expect(read?.effects).toEqual(
        expect.arrayContaining([
          expect.stringContaining("text/plain"),
          expect.stringContaining("Everyone"),
          expect.stringContaining("app.example.com"),
          expect.stringContaining(replacement.sha256),
        ]),
      );
      expect(read?.decision).toMatchObject({
        lines: expect.arrayContaining([{ text: "Everyone can view this file.", kind: "public" }]),
        undo: "call",
      });
      expect((await approve(object, answer.askId)).body.ok).toBe(true);
    };
    await ask();
    expect(await stored(object)).toBeUndefined();
    // The approval names the declared digest. Other bytes fail verification and stay unserved.
    expect(await publish(object, "agent", "change", { replacement })).toMatchObject({ ok: false });
    expect(await stored(object)).toBeUndefined();
    expect(await served(object)).toMatchObject({ keys: ["files/app/app.txt"] });
    expect(await destination(object, "agent")).toEqual(view);
    await ask();
    expect(await publish(object, "agent", "report", { replacement })).toMatchObject({
      ok: true,
      data: { key: "files/app/app.txt", revision: 1, address: "https://app.example.com/app.txt" },
    });
    const active = await activeKey(object);
    expect(await stored(object, active)).toBe("report");
    expect(await stored(object)).toBeUndefined();
    expect(await publish(object, "agent", "report", { replacement })).toMatchObject({
      ok: false,
      error: { code: "invalid" },
    });
    expect(await destination(object, "agent")).toMatchObject({
      ok: true,
      data: { kind: "unsupported", reason: expect.stringContaining("files.publish") },
    });
    expect(await destination(object, "ana")).toEqual({ ok: true, data: { kind: "ordinary", cardId: "app" } });
    expect(await publish(object, "ana", "direct", { path: null })).toMatchObject({ ok: true });
    expect(await stored(object, active)).toBe("direct");
    expect((await op(object, "ana", "files.delete", { cardId: "app", path: null })).body.ok).toBe(true);
    expect(await stored(object, active)).toBeUndefined();
    expect((await destination(object, "agent")).data).toMatchObject({ kind: "ordinary", revision: 3 });
  });

  it("publishes a first version without an address", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        legacyCard({
          id: "quiet",
          kind: "file",
          placeId: null,
          roomId: "team",
          body: { hostname: null, name: "q.txt" },
        }),
      ),
    );
    const view = await destination(object, "ana", "quiet");
    expect(view.data).toEqual({
      kind: "ordinary",
      cardId: "quiet",
      revision: 0,
      binding: expect.any(String),
    });
    const replacement = {
      expectedRevision: 0,
      binding: view.data?.binding,
      size: 5,
      sha256: await digest("quiet"),
    };
    const answer = await (
      await request(object, "ana", "/op/files.publish", {
        method: "POST",
        headers: {
          [INPUT_HEADER]: JSON.stringify({ cardId: "quiet", contentType: "text/plain", replacement }),
        },
        body: "quiet",
      })
    ).json<OpAnswer>();
    expect(answer).toEqual({ ok: true, data: { key: "files/quiet/q.txt", revision: 1 } });
  });

  it("hides staged bytes and refuses concurrent writes and deletion until access is rechecked", async () => {
    const object = await publicFile();
    const { replacement } = await replacementFor(object, "ana", "report");
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let staged!: () => void;
    const started = new Promise<void>((resolve) => (staged = resolve));
    await runInDurableObject(stub(object), (instance) => {
      const bucket = instance.bucket;
      const put = bucket.put.bind(bucket);
      bucket.put = async (...args) => {
        bucket.put = put;
        const result = await put(...args);
        staged();
        await released;
        return result;
      };
    });
    const pending = publish(object, "ana", "report", { replacement });
    await started;
    // A request resolved just before staging (or served by an older Worker) only knows the legacy key.
    expect(await stored(object)).toBeUndefined();
    const privateKey = await inDb(
      object,
      (sql) =>
        sql.exec<{ staging: string }>("SELECT staging FROM site_file_publications WHERE card_id='app'").one()
          .staging,
    );
    expect(await stored(object, privateKey)).toBe("report");
    expect(await served(object)).toMatchObject({ keys: ["files/app/app.txt"] });
    expect(await publish(object, "ana", "direct", { path: null })).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
    expect((await op(object, "ana", "files.delete", { cardId: "app", path: null })).body).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
    await inDb(object, (sql) =>
      putWire(sql, wire("extra", { targetKind: "card", targetId: "app", who: "bob", level: "view" })),
    );
    release();
    expect(await pending).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(await stored(object, privateKey)).toBeUndefined();
    expect(await stored(object)).toBeUndefined();
    expect(await served(object)).toMatchObject({ kind: "objects" });
    expect((await destination(object, "ana")).data).toMatchObject({ kind: "ordinary", revision: 0 });
  });

  it("invalidates a first-publication review after a direct write", async () => {
    const object = await publicFile();
    const { replacement } = await replacementFor(object, "agent", "report");
    const { askId } = await publish(object, "agent", "report", { replacement });
    expect(askId).toBeTruthy();
    expect((await approve(object, askId)).body.ok).toBe(true);
    expect(await publish(object, "ana", "direct", { path: null })).toMatchObject({ ok: true });
    expect((await op(object, "agent", "ask.read", { askId })).body.data?.nextAction).toMatchObject({
      kind: "stop",
      reason: "changed",
    });
    expect(await publish(object, "agent", "report", { replacement })).toMatchObject({ ok: false });
    expect(await stored(object)).toBe("direct");
  });

  it("never serves an interrupted staging and recovers it on the next write", async () => {
    const object = await publicFile();
    await inDb(object, (sql) =>
      sql.exec(
        "INSERT INTO site_file_publications(card_id,revision,staging) VALUES ('app',0,'site-files/app/lost')",
      ),
    );
    await runInDurableObject(stub(object), (instance) => {
      instance.bucket.objects.set("site-files/app/lost", { text: "partial", contentType: "text/plain" });
    });
    expect(await served(object)).toMatchObject({ keys: ["files/app/app.txt"] });
    expect((await destination(object, "agent")).data).toMatchObject({ kind: "ordinary", revision: 0 });
    const { replacement } = await replacementFor(object, "ana", "report");
    expect(await publish(object, "ana", "report", { replacement })).toMatchObject({
      ok: true,
      data: { revision: 1 },
    });
    expect(await stored(object, await activeKey(object))).toBe("report");
    expect(await stored(object, "site-files/app/lost")).toBeUndefined();
    expect(
      await inDb(object, (sql) => sql.exec("SELECT revision,staging FROM site_file_publications").toArray()),
    ).toEqual([{ revision: 1, staging: null }]);
  });

  it("never maps an interrupted upload through a different filename, a folder or a restored database", async () => {
    const object = await publicFile();
    await inDb(object, (sql) =>
      sql.exec(
        "INSERT INTO site_file_publications(card_id,revision,staging) VALUES ('app',0,'site-files/app/pending')",
      ),
    );
    await runInDurableObject(stub(object), (instance) => {
      instance.bucket.objects.set("site-files/app/pending", {
        text: "unpublished",
        contentType: "text/plain",
      });
      instance.bucket.objects.set("files/app/new.txt", { text: "existing", contentType: "text/plain" });
    });
    const configure = async (file?: string) =>
      inDb(object, (sql) =>
        sql.exec(
          "UPDATE card_capabilities SET config=? WHERE card_id='app' AND capability='workload'",
          JSON.stringify({ driver: "site", hostname: "app.example.com", file }),
        ),
      );
    await configure("new.txt");
    expect(await served(object)).toMatchObject({ keys: ["files/app/new.txt"] });
    expect((await destination(object, "agent")).data?.kind).toBe("unsupported");
    expect(await stored(object, "files/app/new.txt")).toBe("existing");
    await configure();
    expect(await served(object)).toMatchObject({ keys: ["files/app/app.txt"] });
    await configure("app.txt");
    await inDb(object, (sql) => sql.exec("DELETE FROM site_file_publications"));
    expect(await served(object)).toMatchObject({ keys: ["files/app/app.txt"] });
    expect(await stored(object)).toBeUndefined();
    expect((await op(object, "ana", "files.delete", { cardId: "app", path: null })).body.ok).toBe(true);
    expect(await stored(object, "site-files/app/pending")).toBeUndefined();
  });

  it("restores a verified file from the state export at its address, without an unfinished upload", async () => {
    const object = await publicFile();
    const { replacement } = await replacementFor(object, "ana", "report");
    expect(await publish(object, "ana", "report", { replacement })).toMatchObject({ ok: true });
    const active = await activeKey(object);
    await inDb(object, (sql) =>
      sql.exec("UPDATE site_file_publications SET staging='site-files/app/unverified' WHERE card_id='app'"),
    );
    const exported = await inDb(object, (sql) => copiedRows(sql));
    expect(exported.site_file_publications).toEqual([
      { card_id: "app", revision: 1, staging: null, active, logical_key: "files/app/app.txt" },
    ]);
    expect(JSON.stringify(exported)).not.toContain("unverified");
    // The restore replaces the Durable Object rows. The bucket keeps the active object.
    await inDb(object, (sql) => {
      sql.exec("DELETE FROM site_file_publications");
      for (const row of exported.site_file_publications)
        sql.exec(
          "INSERT INTO site_file_publications(card_id,revision,staging,active,logical_key) VALUES (?,?,?,?,?)",
          row["card_id"],
          row["revision"],
          row["staging"],
          row["active"],
          row["logical_key"],
        );
    });
    expect(await served(object)).toMatchObject({ kind: "objects", keys: [active] });
    expect(await stored(object, active)).toBe("report");
    // The restored revision still refuses the spent first-version review.
    expect((await destination(object, "agent")).data?.kind).toBe("unsupported");
    expect(await publish(object, "ana", "report", { replacement })).toMatchObject({ ok: false });
    expect(await stored(object, active)).toBe("report");
  });

  it("tells Ask users that only a first version can be approved", async () => {
    const object = await publicFile();
    expect(await publish(object, "ana", "direct", { path: null })).toMatchObject({ ok: true });
    expect((await destination(object, "agent")).data).toEqual({
      kind: "unsupported",
      cardId: "app",
      reason: expect.stringContaining("first version"),
    });
  });
});

describe("ask.read", () => {
  const once = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" } as const;
  const setNote = { cardId: "app", notes: "x" };

  it("tells the caller each state of its Ask and when to retry", async () => {
    const object = await seed();
    const asked = await op(object, "agent", "card.set_data", setNote);
    const askId = String(asked.body.askId);
    const read = async (who: Who) => (await op(object, who, "ask.read", { askId })).body;
    expect((await read("agent")).data).toMatchObject({
      askId,
      state: "pending",
      nextAction: { kind: "wait", onApproval: "returnToClient" },
      askUrl: `https://kit.example.com/ask/${askId}`,
      callerName: "agent",
      approverName: "ana",
      answer: null,
      used: false,
    });
    // Neither the caller nor an approver nor an owner: the Ask reads as missing.
    expect((await read("bob")).error?.code).toBe("not-found");
    expect((await op(object, "ana", "ask.answer", { askId, ...once })).body.ok).toBe(true);
    expect((await read("agent")).data).toMatchObject({
      state: "approved",
      answer: { byName: "ana", duration: "once" },
      used: false,
      next: expect.stringContaining("Retry the exact same call"),
      nextAction: { kind: "retryExact" },
    });
    expect((await read("ana")).data).toMatchObject({ nextAction: { kind: "returnToClient" } });
    expect((await op(object, "agent", "card.set_data", setNote)).body.ok).toBe(true);
    expect((await read("agent")).data).toMatchObject({
      state: "approved",
      used: true,
      nextAction: { kind: "verify", reason: "consumed" },
    });
  });

  it("tells a denial apart from a cancel and from an expiry", async () => {
    const object = await seed();
    const ask = async (input: object) =>
      String((await op(object, "agent", "card.set_data", input)).body.askId);
    const state = async (askId: string) => (await op(object, "agent", "ask.read", { askId })).body.data;
    const denied = await ask(setNote);
    await op(object, "ana", "ask.answer", { askId: denied, answer: "deny" });
    expect(await state(denied)).toMatchObject({
      state: "denied",
      nextAction: { kind: "stop", reason: "denied" },
      answer: { byName: "ana", duration: null },
    });
    const cancelled = await ask({ cardId: "worker", notes: "x" });
    await op(object, "agent", "ask.cancel", { askId: cancelled });
    expect(await state(cancelled)).toMatchObject({
      state: "denied",
      answer: null,
      next: expect.stringContaining("cancelled"),
      nextAction: { kind: "stop", reason: "cancelled" },
    });
    const expired = await ask({ cardId: "vault", notes: "x" });
    await inDb(object, (sql) => sql.exec("UPDATE asks SET expires_at = 1 WHERE id = ?", expired));
    expect(await state(expired)).toMatchObject({
      state: "expired",
      nextAction: { kind: "stop", reason: "expired" },
    });
  });

  it("runs during a pause, and a refused op says how to resume", async () => {
    const object = await seed();
    const askId = String((await op(object, "agent", "card.set_data", setNote)).body.askId);
    expect((await op(object, "ana", "pause.set", { paused: true })).body.ok).toBe(true);
    expect((await op(object, "agent", "ask.read", { askId })).body.data).toMatchObject({ state: "pending" });
    const refused = await op(object, "ana", "card.set_data", setNote);
    expect(refused.body.error).toMatchObject({
      code: "paused",
      message: expect.stringContaining("pause.set"),
    });
  });
});

describe("an unknown identity", () => {
  it("is refused with the verifier and external id to add as a Member", async () => {
    const object = await seed();
    const nobody = { verifier: "token", externalId: "new-client.access" };
    const refused = await op(object, nobody, "card.move", { cardId: "app", toRoomId: "lab" });
    expect(refused.status).toBe(403);
    expect(refused.body.error?.message).toBe(
      "No member holds token:new-client.access. Add it as a Member on the kitshn map.",
    );
  });
});

describe("/api/auth/start (the plain login popup)", () => {
  it("answers the popup page, else a redirect to the map, to GET only and only with a login", async () => {
    const object = await seed();
    const popup = await request(object, "ana", "/api/auth/start?popup=1");
    expect(popup.status).toBe(200);
    expect(popup.headers.get("content-type")).toContain("text/html");
    expect(popup.headers.get("cache-control")).toBe("no-store");
    expect(popup.headers.get("x-frame-options")).toBe("DENY");
    const html = await popup.text();
    expect(html).toContain("kitshn:auth-ready");
    expect(html).toContain("kitshn-auth");

    const tab = await request(object, "ana", "/api/auth/start", { redirect: "manual" });
    expect([tab.status, tab.headers.get("location"), tab.headers.get("cache-control")]).toEqual([
      302,
      "https://kit.example.com/",
      "no-store",
    ]);
    expect((await request(object, "ana", "/api/auth/start?popup=1", { method: "POST" })).status).toBe(405);

    const anonymous = await worker.fetch(
      new Request("https://kit.example.com/api/auth/start?popup=1", {
        headers: { [TEST_OBJECT_HEADER]: object },
      }),
      testEnv,
    );
    expect(anonymous.status).toBe(401);
  });
});

describe("alarm", () => {
  const setTimed = async (object: string, endsAt: number) =>
    String((await op(object, "ana", "wire.set", timedWire(endsAt))).body.data?.wireId);

  it("retires extended Wires only after revocation of that revision and preserves the owner", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), async (instance, { storage }) => {
      const { sql } = storage;
      const now = Date.now();
      migrateV3(storage, "activate-identity");
      const owner = {
        id: "w-owner",
        targetKind: "room",
        targetId: KITSHN_ROOM_ID,
        who: "ana",
        level: "control",
        ops: null,
        endsAt: null,
        requirements: [],
      } as const;
      const timed = {
        ...owner,
        id: "temporary",
        targetId: "team",
        who: "bob",
        endsAt: now,
        requirements: [{ kind: "verification", methods: ["access-passkey"], maxAgeMs: 86_400_000 }],
      } as const;
      const write = (wires: NonNullable<Parameters<typeof changeIdentity>[1]["wires"]>) =>
        changeIdentity(
          storage,
          { revision: identitySnapshot(sql).revision, wires },
          { extendedWrites: true, supported: () => true, authorize: () => true },
        );
      write([owner, timed]);
      const projection = currentProjection(sql)!;
      expect(JSON.stringify(freshPasskeyPolicy(projection.facts, now, projection))).toContain(
        people.ana.externalId,
      );
      const run = (at: number) => {
        const expired = expiredForReconcile(sql, at);
        return expired.length ? instance["expire"](expired, at) : instance["reconcile"](at, []);
      };
      // A pending local route must be checked against the audience at observation time.
      const evidence = routeEvidence(projection.facts, "app" as CardId, now - 1, projection);
      expect(evidence).toContain(people.bob.externalId);
      sql.exec(
        "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan,activated,data_ready) VALUES ('r','app','ana','q','m','routing',1,?,?,1)",
        JSON.stringify({ hostnames: [], placeId: null, managesData: false, retire: null, tunnelId: null }),
        evidence,
      );
      await run(now - 1);
      expect(sql.exec("SELECT routed_at FROM site_releases").one().routed_at).toBeNull();
      instance.cf.take();
      const config = instance["cloudflareOnce"];
      instance["cloudflareOnce"] = null;
      await expect(run(now)).rejects.toThrow("Cloudflare is unavailable");
      expect(expiredForReconcile(sql, now)).toEqual([timed]);
      instance["cloudflareOnce"] = config;
      markCapabilityDesired(sql, "app", "expose", 1);
      instance.cf.fail((call) => call.op === "revoke", 500);
      await expect(run(now)).rejects.toThrow("K-409");
      expect(expiredForReconcile(sql, now)).toEqual([timed]);
      expect(pendingCapabilitySync(sql)).toContainEqual(
        expect.objectContaining({ cardId: "app", error: "Cloudflare reconciliation failed." }),
      );
      instance.cf.heal();
      const replacement = { ...timed, targetId: "lab" };
      instance.cf.fail((call) => {
        if (call.op === "revoke") write([replacement]);
        return false;
      }, 500);
      await expect(run(now + 120000)).rejects.toThrow("Projection changed");
      expect(expiredForReconcile(sql, now)).toEqual([replacement]);
      instance.cf.heal();
      await run(now + 240000);
      expect(expiredForReconcile(sql, now)).toEqual([]);
      expect(identitySnapshot(sql).wires).toContainEqual(
        expect.objectContaining({ id: owner.id, who: owner.who, asks: null, needsPasskey: false }),
      );
      expect(sql.exec("SELECT wire_id FROM wire_requirements").toArray()).toEqual([]);
      expect(pendingCapabilitySync(sql)).toEqual([]);
    });
  });

  // Miniflare runs a due alarm by itself, so these tests wait for its effects instead of calling it.
  it("keeps the earliest due time and ends Access sessions before a timed Wire goes (K-409)", async () => {
    const object = await seed();
    const soon = Date.now() + HOUR;
    const soonId = await setTimed(object, soon);
    await setTimed(object, soon + HOUR);
    // Each write runs the reconciler in the alarm first; then the alarm waits for the earliest end.
    await until(async () => (await alarmAt(object)) === soon);
    await cfTake(object);
    const pastId = await setTimed(object, Date.now() - 1000);
    await until(async () => (await inDb(object, (sql) => getWire(sql, pastId))) === null);
    // `team` holds the exposed card `app`, so its Access application ends its sessions.
    expect(await cfTake(object)).toContain("revoke");
    expect(await inDb(object, (sql) => getWire(sql, soonId))).not.toBeNull();
    await until(async () => (await alarmAt(object)) === soon);
  });

  describe("a service token that Cloudflare does not make", () => {
    const MINUTE = 60_000;

    /** A quiet installation with no relay token, whose alarm runs at chosen times. */
    async function noToken(status: number | null) {
      const object = await seed();
      await settled(object);
      await runInDurableObject(stub(object), (instance, state) => {
        state.storage.sql.exec("DELETE FROM secrets");
        instance.account.failStatus = status;
      });
      const start = Date.now();
      /** Runs the alarm `at` ms after the start: how often it asked Cloudflare, and how long until it runs again. */
      return (at: number, fail = true) =>
        runInDurableObject(stub(object), async (instance, state) => {
          const clock = vi.spyOn(Date, "now").mockReturnValue(start + at);
          try {
            instance.account.fail = fail ? "service_tokens" : null;
            instance.account.calls.length = 0;
            await state.storage.deleteAlarm();
            await instance.alarm();
            return {
              tries: instance.account.calls.length,
              next: ((await state.storage.getAlarm()) ?? Infinity) - start - at,
              token: (await instance["relayToken"]()) !== null,
            };
          } finally {
            clock.mockRestore();
          }
        });
    }

    it("tries again after a wait that grows to an hour, then stops waking for it", async () => {
      const alarm = await noToken(503);
      let at = 0;
      for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
        expect(await alarm(at)).toEqual({ tries: 1, next: minutes * MINUTE, token: false });
        at += minutes * MINUTE;
      }
      const made = await alarm(at, false);
      expect([made.tries, made.token]).toEqual([1, true]);
      expect(made.next).toBeGreaterThan(HOUR);
      expect((await alarm(at + MINUTE)).tries).toBe(0);
    });

    it("keeps its place in the wait when another change runs the reconciler", async () => {
      const alarm = await noToken(null);
      await alarm(0);
      expect(await alarm(20_000)).toEqual({ tries: 0, next: 40_000, token: false });
      expect(await alarm(MINUTE)).toEqual({ tries: 1, next: 2 * MINUTE, token: false });
    });

    it("tries a refusal again after an hour", async () => {
      expect(await (await noToken(403))(0)).toEqual({ tries: 1, next: HOUR, token: false });
    });

    it("keeps the waits out of an export, and drops the wait of a card that no hook calls any more", async () => {
      const object = await seed();
      await settled(object);
      const waits = () => inDb(object, (sql) => getMeta(sql, TOKEN_WAITS_KEY));
      const run = (hooks: Record<string, unknown>) =>
        runInDurableObject(stub(object), async (instance, state) => {
          const { sql } = state.storage;
          sql.exec("DELETE FROM secrets");
          instance.account.fail = "service_tokens";
          const body = { active: { hooks } };
          putCard(sql, legacyCard({ id: "hooked", kind: "site", placeId: null, roomId: "lab", body }));
          await state.storage.deleteAlarm();
          await instance.alarm();
        });
      await run({ x: { target: { kind: "card", cardId: "app", path: "/in" }, grantedBy: "ana" } });
      expect(await waits()).toContain("site-hook-token:app");
      const exported = await inDb(object, (sql) => JSON.stringify(copiedRows(sql).meta));
      expect(exported).not.toMatch(/session-relay-token|site-hook-token/);
      await run({});
      expect(await waits()).toContain("session-relay-token");
      expect(await waits()).not.toContain("site-hook-token");
    });
  });

  it("keeps expired Wires and retries when revoking fails, without throwing", async () => {
    const object = await seed();
    // A first run makes the Access app of `app`; an app that a run only now makes has no session to end.
    const later = Date.now() + HOUR;
    await setTimed(object, later);
    await until(async () => (await alarmAt(object)) === later);
    await runInDurableObject(stub(object), (instance) => {
      instance.cf.fail((call) => call.op === "revoke", 500);
    });
    const before = Date.now();
    const pastId = await setTimed(object, before - 1000);
    await until(async () => (await cfCalls(object)).includes("revoke"));
    await until(async () => ((await alarmAt(object)) ?? 0) > before + 30_000);
    expect(await inDb(object, (sql) => getWire(sql, pastId))).not.toBeNull();
  });
});

describe("alarm after an op that asks for the reconciler", () => {
  const ana: Caller = {
    memberId: "ana" as MemberId,
    passkey: false,
    preview: false,
    ask: NO_ASK_HINT,
    plugin: null,
  };
  const exposures = (...hosts: (readonly [string, string])[]) =>
    new TextEncoder().encode(
      JSON.stringify(
        hosts.map(([cardId, hostname]) => ({ cardId, hostname, service: { kind: "port", port: 80 } })),
      ),
    ).buffer as ArrayBuffer;

  /**
   * A map whose alarm waits for a timed Wire an hour away. The place `box` has a tunnel and runs the compose apps
   * `shop` and `dev`. Its daemon reports tunnel exposures of both and of the preview `shop-pr-42`, which the
   * reconciler leaves out while no such card runs on `box`.
   */
  async function timedMap() {
    const object = await seed();
    await runInDurableObject(stub(object), (instance, state) => {
      instance.tunnels.set("box", "tun-box");
      const sql = state.storage.sql;
      putCard(sql, legacyCard({ id: "box", kind: "place", placeId: null, roomId: "team", body: {} }));
      for (const id of ["shop", "dev"])
        putCard(
          sql,
          legacyCard({ id, kind: "compose-app", placeId: "box", roomId: "team", body: { project: id } }),
        );
      putPluginKv(
        sql,
        DAEMON_EXPOSURES_KIND,
        "box/legacy",
        exposures(
          ["shop", "shop.example.com"],
          ["dev", "dev.example.com"],
          ["shop-pr-42", "shop-pr-42.example.com"],
        ),
      );
    });
    const endsAt = Date.now() + HOUR;
    expect((await op(object, "ana", "wire.set", timedWire(endsAt))).body.ok).toBe(true);
    await until(async () => (await alarmAt(object)) === endsAt);
    return { object, endsAt };
  }

  it("card.set_place preserves the reported tunnel even without a deployment record", async () => {
    const { object } = await timedMap();
    await inDb(object, (sql) =>
      putCard(sql, legacyCard({ id: "other", kind: "place", placeId: null, roomId: "team", body: {} })),
    );
    const routes = () => inDb(object, (sql) => daemonTunnels(sql, loadGraph(sql)));
    const before = await routes();
    expect(before.some((route) => route.cardId === "shop" && route.placeId === "box")).toBe(true);
    const result = await op(object, "ana", "card.set_place", { cardId: "shop", placeId: "other" });
    expect(result.body.error?.message).toContain("tunnel");
    expect(await routes()).toEqual(before);
  });

  /** Runs an op as `/op` does and reads the alarm right after it, before the alarm can run. */
  const opThenAlarm = (object: string, name: string, input: unknown) =>
    runInDurableObject(stub(object), async (instance, state) => {
      const outcome = await instance.op(ana, name, input);
      return { ok: outcome.result.ok, alarm: await state.storage.getAlarm() };
    });

  /** The kinds of the applied Cloudflare objects of `cardId` and of its hostname. */
  const objectsOf = (object: string, cardId: string, hostname: string) =>
    inDb(object, (sql) =>
      CF_KINDS.flatMap((kind) => cfObjectsOfKind(sql, kind))
        .filter((row) => row.applied !== null && (row.key === hostname || row.key.startsWith(`${cardId}:`)))
        .map((row) => row.kind)
        .sort(),
    );

  /** The hostnames of the ingress of the tunnel of `box` that the reconciler applied. */
  const ingressHosts = (object: string) =>
    inDb(object, (sql) => {
      const row = cfObjectsOfKind(sql, "tunnel_ingress").find((each) => each.key === "tun-box");
      expect(row?.error).toBeNull();
      const body = row?.desired as { ingress: { hostname?: string }[] };
      return body.ingress.flatMap((rule) => rule.hostname ?? []);
    });

  it("keeps the alarm of preview_ensure and preview_remove due, so a removed preview loses its Cloudflare objects", async () => {
    const { object, endsAt } = await timedMap();
    expect(await ingressHosts(object)).toEqual(["dev.example.com", "shop.example.com"]);
    for (const [cardId, hostname, kinds] of [
      ["shop", "shop-pr-42.example.com", ["access_app", "access_policy", "dns"]],
      ["worker", "worker-pr-42.example.com", ["access_app", "access_policy", "dns", "worker_route"]],
    ] as const) {
      const previewId = `${cardId}-pr-42`;
      const ensured = await opThenAlarm(object, "deploy.preview_ensure", {
        cardId,
        pr: 42,
        hostname,
        roomId: "team",
      });
      // The bug: the op ended with no event, so its own alarm update moved the due run to the timed Wire.
      expect([ensured.ok, (ensured.alarm ?? Infinity) <= Date.now()]).toEqual([true, true]);
      await until(async () => (await objectsOf(object, previewId, hostname)).length === kinds.length);
      expect(await objectsOf(object, previewId, hostname)).toEqual(kinds);
      if (cardId === "shop") expect(await ingressHosts(object)).toContain(hostname);
      await until(async () => (await alarmAt(object)) === endsAt);
      await cfTake(object);

      const removed = await opThenAlarm(object, "deploy.preview_remove", { cardId, pr: 42 });
      expect([removed.ok, (removed.alarm ?? Infinity) <= Date.now()]).toEqual([true, true]);
      await until(async () => (await objectsOf(object, previewId, hostname)).length === 0);
      expect(await cfTake(object)).toEqual(expect.arrayContaining(kinds.map((kind) => `remove ${kind}`)));
      await until(async () => (await alarmAt(object)) === endsAt);
    }
    // The daemon still reports the tunnel exposure of the removed preview; it stays out of the ingress.
    expect(await ingressHosts(object)).toEqual(["dev.example.com", "shop.example.com"]);
  });

  it("removes the Cloudflare objects of a card that card.delete removes", async () => {
    const { object, endsAt } = await timedMap();
    const deleted = await opThenAlarm(object, "card.delete", { cardId: "shop" });
    expect([deleted.ok, (deleted.alarm ?? Infinity) <= Date.now()]).toEqual([true, true]);
    await until(async () => (await objectsOf(object, "shop", "shop.example.com")).length === 0);
    expect(await ingressHosts(object)).toEqual(["dev.example.com"]);
    await until(async () => (await alarmAt(object)) === endsAt);
  });

  it("keeps the run of new daemon exposures due when an op with no graph change ends after them", async () => {
    const { object, endsAt } = await timedMap();
    expect(await objectsOf(object, "dev", "dev.example.com")).toEqual(["access_app", "access_policy", "dns"]);
    // As `compose.remove`: the daemon reports its exposures without `dev` while the op still runs, and the op ends
    // with no event.
    const after = await runInDurableObject(stub(object), async (instance, state) => {
      putPluginKv(
        state.storage.sql,
        DAEMON_EXPOSURES_KIND,
        "box/legacy",
        exposures(["shop", "shop.example.com"]),
      );
      await (instance as unknown as { exposuresChanged(): Promise<void> }).exposuresChanged();
      const outcome = await instance.op(ana, "plugins.list", {});
      expect([outcome.result.ok, outcome.events]).toEqual([true, []]);
      return state.storage.getAlarm();
    });
    expect(after ?? Infinity).toBeLessThanOrEqual(Date.now());
    await until(async () => (await objectsOf(object, "dev", "dev.example.com")).length === 0);
    expect(await ingressHosts(object)).toEqual(["shop.example.com"]);
    await until(async () => (await alarmAt(object)) === endsAt);
  });
});

describe("live WebSocket", () => {
  async function listen(object: string, who: Who) {
    const response = await request(object, who, "/ws", { headers: { upgrade: "websocket" } });
    const socket = response.webSocket;
    if (!socket) throw new Error(`no socket: ${response.status}`);
    socket.accept();
    const events: unknown[] = [];
    socket.addEventListener("message", (event) => events.push(JSON.parse(String(event.data))));
    return { socket, events };
  }

  it("tells a tab that stayed connected through a deploy once, and nothing on the next wake", async () => {
    const object = await seed();
    const { version } = testRelease;
    const wake = async () => {
      await evictDurableObject(stub(object));
      await inDb(object, () => {});
    };
    const before = await listen(object, "ana");
    // A socket from before tabs kept a release.
    const older = await listen(object, "ana");
    await runInDurableObject(stub(object), (_, state) => {
      state.getWebSockets(TAB_TAG)[1]!.serializeAttachment(null);
    });
    try {
      testRelease.version = "3.0.1-test";
      await wake();
      const after = await listen(object, "ana");
      const told = [{ type: "release.changed" }];
      await until(() => before.events.length > 0 && older.events.length > 0);
      await wake();
      await wake();
      // A later event proves that the sockets still work and that no second notice came before it.
      expect((await op(object, "ana", "room.create", { parentRoomId: "team", name: "Attic" })).body.ok).toBe(
        true,
      );
      const changed = expect.objectContaining({ type: "graph.changed" });
      await until(() => before.events.length > 1 && older.events.length > 1 && after.events.length > 0);
      expect(before.events).toEqual([...told, changed]);
      expect(older.events).toEqual([...told, changed]);
      expect(after.events).toEqual([changed]);
      after.socket.close();
    } finally {
      testRelease.version = version;
      before.socket.close();
      older.socket.close();
    }
  });

  // Every graph row write changes graph_revision, including tags and member edges.
  const activity = (object: string) =>
    inDb(object, (sql) => ({
      revision: getMeta(sql, "graph_revision"),
      ...sql
        .exec<{ count: number; latest: number }>("SELECT count(*) AS count, max(id) AS latest FROM changes")
        .one(),
    }));

  it("keeps equal edits out of Activity and other tabs, so Undo reverts the last real edit", async () => {
    const object = await seed();
    const data = { cardId: "app", name: "App", notes: "draft", icon: "builtin" };
    const grant = { ...share("app"), who: "ci", level: "control", ops: ["card.set_tags", "card.set_data"] };
    const member = { kind: "set", name: "Crew", memberIds: ["ci", "bob"] };
    const edit = async (name: string, input: unknown) => {
      const { body } = await op(object, "ana", name, input);
      expect(body, name).toMatchObject({ ok: true });
      return body.data!;
    };
    await edit("card.set_data", data);
    await edit("card.set_tags", { cardId: "app", tags: ["archived", "disabled"] });
    const { wireId } = await edit("wire.set", grant);
    const { memberId } = await edit("member.set", { ...member, memberId: null });
    const before = await activity(object);
    const bob = await listen(object, "bob");
    try {
      const same = async (name: string, input: unknown) => {
        expect(await edit(name, input), name).toMatchObject({ changeId: "0" });
      };
      await same("card.set_data", { cardId: "app", name: "App" });
      await same("card.set_data", data);
      await same("card.set_tags", { cardId: "app", tags: ["disabled", "archived"] });
      await same("card.move", { cardId: "app", toRoomId: "team" });
      await same("room.rename", { roomId: "team", name: "team" });
      await same("wire.set", { ...grant, wireId, ops: grant.ops.toReversed() });
      await same("member.set", { ...member, memberId, memberIds: member.memberIds.toReversed() });
      expect((await op(object, "bob", "card.set_data", data)).status).toBe(403);
      expect(await activity(object)).toEqual(before);
      const next = { ...data, notes: "final" };
      const { changeId } = await edit("card.set_data", next);
      await same("card.set_data", next);
      const after = await activity(object);
      expect(after.count).toBe(before.count + 1);
      expect(after.revision).not.toBe(before.revision);
      expect(String(after.latest)).toBe(changeId);
      const undo = await edit("change.undo", { changeId: String(after.latest) });
      expect(await inDb(object, (sql) => getCard(sql, "app"))).toMatchObject({
        name: "App",
        icon: "builtin",
        notes: "draft",
      });
      await until(() => bob.events.length >= 2);
      expect(bob.events).toEqual([
        { type: "graph.changed", changeId },
        { type: "graph.changed", changeId: undo.changeId },
      ]);
    } finally {
      bob.socket.close();
    }
  });

  it.each([
    [
      "card.set_capability",
      { cardId: "vault", capability: "values_meta", config: { allowInPreviews: true } },
    ],
    ["card.set_data", { cardId: "app", name: "App" }],
    ["actions.configure", { cardId: "vault", actions: null }],
  ] as const)("refreshes only the Ask audience when approving an equal edit with %s", async (name, input) => {
    const object = await seed();
    expect((await op(object, "ana", name, input)).body.ok).toBe(true);
    const askId = (await op(object, "agent", name, input)).body.askId;
    expect(askId).toBeTruthy();
    expect(
      (
        await op(object, "ana", "ask.answer", {
          askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        })
      ).body.ok,
    ).toBe(true);
    const before = await activity(object);
    const ana = await listen(object, "ana");
    const bob = await listen(object, "bob");
    try {
      expect((await op(object, "agent", name, input)).body.data).toEqual({ changeId: "0" });
      await until(() => ana.events.length > 0);
      expect(ana.events).toEqual([{ type: "ask.used", askId }]);
      expect(bob.events).toEqual([]);
      expect(await activity(object)).toEqual(before);
      expect(await inDb(object, (sql) => decodeSpec(getAsk(sql, askId!)!.spec).usedAt)).toBeGreaterThan(0);
    } finally {
      ana.socket.close();
      bob.socket.close();
    }
  });

  it("pushes graph changes to every tab and Ask events only to the caller and approvers", async () => {
    const object = await seed();
    const ana = await listen(object, "ana");
    const bob = await listen(object, "bob");
    const changed = await op(object, "ana", "card.set_data", { cardId: "app", notes: "x" });
    const graphChanged = { type: "graph.changed", changeId: changed.body.data?.changeId };
    await until(() => ana.events.length === 1 && bob.events.length === 1);
    expect(bob.events).toEqual([graphChanged]);

    const asked = await op(object, "agent", "card.set_data", { cardId: "app", notes: "y" });
    await until(() => ana.events.length === 2);
    expect(ana.events[1]).toEqual({ type: "ask.created", askId: asked.body.askId });
    await op(object, "ana", "wire.delete", { wireId: "w-agent" });
    await until(() => bob.events.length === 2);
    expect(bob.events.map((event) => (event as { type: string }).type)).toEqual([
      "graph.changed",
      "graph.changed",
    ]);
    ana.socket.close();
    bob.socket.close();
  });

  it("names the addresses that a Worker keeps when its deploy names none, and keeps those", async () => {
    const object = await seed();
    const hosts = ["shop.example.com", "b.example.com"];
    await inDb(object, (sql) => {
      const card = getCard(sql, "worker")!;
      const config = { ...card.capabilities.workload!.config, hostnames: hosts };
      putCard(sql, withCapability(card, "workload", config));
      putWire(sql, wire("open", { who: "everyone", level: "view", targetKind: "card", targetId: "worker" }));
      putWire(
        sql,
        wire("agent-worker", { who: "agent", asks: "ana", targetKind: "card", targetId: "worker" }),
      );
    });
    const deploy = { cardId: "worker", module: "export default {}" };
    const { askId } = (await op(object, "agent", "cf-app.deploy", deploy)).body;
    const lines = await inDb(object, (sql) => decodeSpec(getAsk(sql, askId!)!.spec).effects);
    expect(lines).toContain(`Address: ${hosts.join(", ")}`);
    expect(lines).toContain("Anyone on the internet can open this app. Everyone may view it.");
    expect((await op(object, "ana", "cf-app.deploy", deploy)).body.ok).toBe(true);
    const kept = await inDb(
      object,
      (sql) => getCard(sql, "worker")!.capabilities.workload!.config["hostnames"],
    );
    expect(kept).toEqual(hosts);
  });

  it("pushes each state of a job with its card and kind, only to the tabs that see the card (M3)", async () => {
    const object = await seed();
    const ana = await listen(object, "ana");
    const bob = await listen(object, "bob");
    const deployed = await op(object, "ana", "cf-app.deploy", {
      cardId: "worker",
      module: "export default {}",
      compatibilityDate: "2026-10-20",
    });
    expect(deployed.body.ok).toBe(true);
    const jobEvents = (tab: typeof ana) =>
      tab.events.filter((event) => (event as { type?: string }).type === "job.updated");
    await until(() => jobEvents(ana).length === 2);
    const job = { type: "job.updated", cardId: "worker", kind: "deploy", progress: null };
    expect(jobEvents(ana)).toEqual([
      { ...job, jobId: expect.any(String), state: "running" },
      { ...job, jobId: expect.any(String), state: "succeeded" },
    ]);
    // Bob cannot see the card, so no event names it, its job or its progress to him.
    expect(
      await inDb(object, (sql) =>
        seesCard(loadGraph(sql), "bob" as MemberId, "worker" as CardId, Date.now()),
      ),
    ).toBe(false);
    expect(jobEvents(bob)).toEqual([]);
    ana.socket.close();
    bob.socket.close();
  });
});

describe("plugin ops", () => {
  const set = (object: string, who: Who, value: string) =>
    op(object, who, "secrets.set", { cardId: "vault", key: "API_KEY", value, preview: false });

  it("seals stores.set with AES-256-GCM and opens it on stores.read, through the one rule", async () => {
    const current = await seed();
    expect((await set(current, "ana", "s3cret")).body).toEqual({ ok: true, data: {} });
    const row = await inDb(current, (sql) => getValue(sql, "vault", "API_KEY"));
    expect(row?.encrypted).toBe(true);
    expect(row?.value.startsWith("v1.")).toBe(true);
    expect(row?.value).not.toContain("s3cret");
    const read = await op(current, "ana", "secrets.read", { cardId: "vault", key: "API_KEY" });
    expect(read.body).toEqual({ ok: true, data: { value: "s3cret" } });
    expect((await set(current, "bob", "other")).body.error?.code).toBe("refused");
    // The map snapshot never carries a store value.
    const state = await (await request(current, "ana", "/api/state")).text();
    expect(state).not.toContain("s3cret");
    expect(state).not.toContain(row?.value ?? "-");
  });

  it("passes the preview flag to the plugin and stops plugin ops during a pause", async () => {
    const current = await seed();
    expect((await set(current, "ci", "from-main")).body.ok).toBe(true);
    const preview = await set(current, { ...people.ci, preview: true }, "from-a-pull-request");
    expect([preview.status, preview.body.error?.code]).toEqual([403, "refused"]);
    await op(current, "ana", "pause.set", { paused: true });
    const paused = await op(current, "ana", "secrets.read", { cardId: "vault", key: "API_KEY" });
    expect([paused.status, paused.body.error?.code]).toEqual([423, "paused"]);
  });

  it("asks for a plugin op with its secret field hidden, and runs only the exact approved re-send once (K-1714)", async () => {
    const current = await seed();
    const asked = await set(current, "agent", "hunter2");
    expect(asked.status).toBe(202);
    const view = (await (await request(current, "ana", `/api/asks/${asked.body.askId}`)).json()) as {
      op: string;
      text: string;
    };
    expect(view.op).toBe("secrets.set");
    expect(view.text).toBe("set the secret API_KEY of vault (preview value: false)");
    const once = {
      askId: asked.body.askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    };
    expect((await op(current, "ana", "ask.answer", once)).body.ok).toBe(true);
    // The hidden value is bound too: another value is another call, which asks again.
    const changed = await set(current, "agent", "hunter3");
    expect(changed.status).toBe(202);
    expect(changed.body.askId).not.toBe(asked.body.askId);
    expect((await set(current, "agent", "hunter2")).body.ok).toBe(true);
    expect((await set(current, "agent", "hunter2")).status).toBe(202);
    const asks = await inDb(current, (sql) => sql.exec<{ spec: string }>("SELECT spec FROM asks").toArray());
    expect(JSON.stringify(asks)).not.toContain("hunter2");
  });

  it("binds a structured edit to an installed target and retries only that approved edit", async () => {
    const object = await seed();
    const target = groceriesTarget();
    const item = "private-input-sentinel";
    const prev = target.read(item);
    const input = {
      cardId: "app",
      action: "adjust",
      destination: "groceries",
      definitionRevision: "v1",
      expectedRevision: prev.revision,
      body: { item, quantity: prev.quantity + 2 },
    };
    const name = "actions.edit_v1";
    let dispatches = 0;
    let lost = false,
      malformed = false,
      probes = 0;
    const invoke = (
      raw: unknown,
      id: string,
      installed = true,
      operation = name,
      who = "agent",
      extra: Partial<Caller> = {},
    ) =>
      runInDurableObject(stub(object), async (_, state) => {
        const edit = structuredEdit({
          graph: () => loadGraph(state.storage.sql),
          cardId: "app" as CardId,
          action: "adjust",
          destination: "groceries",
          definitionRevision: "v1",
          body: Schema.Struct({
            item: Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(80)),
            quantity: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999 })),
          }),
          result: Schema.Union([
            Schema.Struct({
              ok: Schema.Literal(true),
              plan: Schema.Literal("saved"),
              revision: Schema.String,
              cartSync: Schema.Literals(["synced", "failed"]),
            }),
            Schema.Struct({
              ok: Schema.Literal(false),
              error: Schema.Literals(["unsupported", "invalid", "conflict", "replay"]),
            }),
          ]),
          supports: (...args) => {
            probes++;
            return target.supports(...args);
          },
          edit: async (request) => {
            dispatches++;
            const result = await target.edit(request);
            if (lost) throw Error(item);
            if (malformed) return { ok: true } as typeof result;
            return result;
          },
        });
        const caller: Caller = {
          memberId: who as MemberId,
          passkey: false,
          preview: false,
          ask: NO_ASK_HINT,
          plugin: null,
          ...extra,
        };
        const actions = actionsPlugin({
          graph: () => loadGraph(state.storage.sql),
          schedules: () => [],
          reservedTargets: () => ({ hosts: [], zones: [] }),
          webhookToken: async () => {
            throw Error();
          },
          configure: async () => {
            throw Error();
          },
        });
        const registry = installed ? editRegistry(actions, edit, caller, id) : createRegistry([actions]);
        expect(mcpTools(registry).some((tool) => tool.name === name)).toBe(installed);
        return (
          await runOp(state.storage, caller, operation, raw, Date.now(), {
            askKey: new Uint8Array(32),
            registry,
            body: null,
            publish: () => {},
            ...(id ? { requestId: id } : {}),
          })
        ).result;
      });
    const blocked = await invoke(input, "blocked", true, name, "stranger");
    expect(blocked).toMatchObject({ ok: false, error: { code: "refused" } });
    for (const patch of [
      { cardId: "absent" },
      { destination: "other" },
      { definitionRevision: "old" },
      { action: "other" },
    ]) {
      expect(await invoke({ ...input, ...patch }, crypto.randomUUID(), true, name, "stranger")).toEqual(
        blocked,
      );
    }
    for (const extra of [
      { preview: true },
      { memberId: "everyone" as MemberId },
      { siteButton: { cardId: "app" as CardId, grantedBy: "ana" as MemberId } },
      { plugin: { name: "fixture", placeId: "app" as CardId } },
    ]) {
      expect(await invoke(input, crypto.randomUUID(), true, name, "agent", extra)).toMatchObject({
        ok: false,
        error: { code: "refused" },
      });
    }
    expect(await invoke(input, "")).toMatchObject({ ok: false, error: { code: "refused" } });
    for (const [level, op] of [
      ["view", "action.adjust"],
      ["use", "action.other"],
    ] as const) {
      await inDb(object, (sql) => putWire(sql, wire("limited", { who: "bob", level, ops: [op] })));
      expect((await invoke(input, crypto.randomUUID(), true, name, "bob")).ok).toBe(false);
    }
    expect(probes).toBe(0);
    const original = await inDb(object, (sql) => getCard(sql, "app")!);
    for (const changed of [
      withCapability(original, "actions", { adjust: { run: ["test"], level: "use" } }),
      { ...original, placeId: "worker" as CardId },
    ]) {
      await inDb(object, (sql) => putCard(sql, changed));
      expect((await invoke(input, crypto.randomUUID())).ok).toBe(false);
    }
    await inDb(object, (sql) => {
      putCard(sql, original);
      putWire(sql, wire("w-agent", { who: "agent", level: "use", ops: ["action.adjust"], asks: "ana" }));
    });
    for (const extra of [
      { stdin: true },
      { extra: true },
      { body: { ...input.body, extra: true } },
      { body: { ...input.body, item: "x".repeat(17000) } },
      { destination: "other" },
      { definitionRevision: "v0" },
    ]) {
      const result = await invoke({ ...input, ...extra }, crypto.randomUUID());
      expect(result).toMatchObject({ ok: false, error: expect.anything() });
      expect(JSON.stringify(result)).not.toContain(item);
    }
    expect((await invoke(input, "old-worker", false)).ok).toBe(false);
    expect((await invoke(input, "old-client", true, "action.run")).ok).toBe(false);
    target.enabled = false;
    expect((await invoke(input, "rolled-back")).ok).toBe(false);
    target.enabled = true;
    expect(dispatches).toBe(0);
    expect(await inDb(object, (sql) => sql.exec("SELECT id FROM asks").toArray())).toEqual([]);
    const asked = await invoke(input, "edit-1");
    if (!("askId" in asked)) throw Error(JSON.stringify(asked));
    const askId = asked.askId;
    const status = (requestId: string, who: string) => invoke({ requestId }, "", true, "command.status", who);
    expect(await status("edit-1", "agent")).toMatchObject({ ok: true, data: { outcome: "ask", askId } });
    expect((await status("edit-1", "stranger")).ok).toBe(false);
    expect((await op(object, "stranger", "ask.read", { askId })).body.ok).toBe(false);
    expect((await op(object, "ana", "ask.read", { askId })).body.data).toMatchObject({
      requestedDuration: "once",
      effects: expect.arrayContaining([expect.stringMatching(/^Edit reference /)]),
    });
    expect((await op(object, "agent", "ask.read", { askId })).body.data?.nextAction).toMatchObject({
      kind: "wait",
    });
    const approve = (duration: string) =>
      op(object, "ana", "ask.answer", {
        askId,
        answer: "approve",
        duration,
        opScope: "op",
        targetScope: "card",
      });
    expect((await approve("1h")).body.ok).toBe(false);
    expect((await approve("once")).body.ok).toBe(true);
    target.enabled = false;
    expect((await invoke(input, "edit-1")).ok).toBe(false);
    target.enabled = true;
    for (const patch of [{ body: { item, quantity: 4 } }, { expectedRevision: "1" }]) {
      expect(await invoke({ ...input, ...patch }, crypto.randomUUID())).toMatchObject({
        ok: false,
        askId: expect.any(String),
      });
    }
    expect(dispatches).toBe(0);
    target.failSync = true;
    expect(await invoke(input, "edit-1")).toMatchObject({
      ok: true,
      data: { plan: "saved", cartSync: "failed" },
    });
    expect(await invoke(input, "edit-1")).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(await status("edit-1", "agent")).toMatchObject({
      ok: true,
      data: { outcome: "committed", result: null },
    });
    expect(dispatches).toBe(1);
    expect(target.read(item).quantity).toBe(2);
    expect(await invoke(input, "stale", true, name, "ana")).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
    lost = true;
    const next = { ...input, expectedRevision: "1", body: { item, quantity: 3 } };
    const reply = await invoke(next, "lost-reply", true, name, "ana");
    expect(reply).toMatchObject({ ok: false, error: { message: expect.stringContaining("unknown") } });
    expect(JSON.stringify(reply)).not.toContain(item);
    expect(await invoke(next, "lost-reply", true, name, "ana")).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
    expect(await status("lost-reply", "ana")).toMatchObject({ ok: true, data: { outcome: "unknown" } });
    expect((await status("lost-reply", "agent")).ok).toBe(false);
    expect(dispatches).toBe(3);
    expect(target.read(item)).toEqual({ quantity: 3, revision: "2" });
    lost = false;
    malformed = true;
    expect(await invoke({ ...next, expectedRevision: "2" }, "bad-result", true, name, "ana")).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("invalid edit result") },
    });
    expect(target.read(item).revision).toBe("3");
    expect(dispatches).toBe(4);
    expect(
      await inDb(object, (sql) =>
        sql
          .exec(
            "SELECT caller, state, count(*) AS n FROM jobs WHERE kind = 'action' GROUP BY caller, state ORDER BY caller",
          )
          .toArray(),
      ),
    ).toEqual([
      { caller: "agent", state: "succeeded", n: 1 },
      { caller: "ana", state: "failed", n: 3 },
    ]);
    const evidence = await inDb(object, (sql) =>
      ["asks", "command_receipts", "jobs", "changes"].map((table) =>
        sql.exec("SELECT * FROM " + table).toArray(),
      ),
    );
    expect(JSON.stringify(evidence)).not.toContain(item);
  });
  async function migratedFile() {
    const current = await seed();
    await inDb(current, (sql) => {
      sql.exec(
        `CREATE TABLE library (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, file_name TEXT,
          thread TEXT, machine TEXT, size INTEGER NOT NULL, content_type TEXT NOT NULL, created_at INTEGER NOT NULL,
          source TEXT UNIQUE, added_by TEXT, current_slot INTEGER NOT NULL DEFAULT 0, agent_tray INTEGER NOT NULL DEFAULT 0,
          previous_size INTEGER, previous_type TEXT)`,
      );
      sql.exec("CREATE INDEX library_previous ON library (previous_size) WHERE previous_size IS NOT NULL");
      sql.exec("CREATE INDEX library_added ON library (kind) WHERE added_by IS NOT NULL");
      sql.exec(
        "CREATE TABLE library_addresses (kind TEXT NOT NULL, name TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY (kind, name))",
      );
      sql.exec("CREATE INDEX library_addresses_item ON library_addresses (item_id)");
      sql.exec(`INSERT INTO library (id,kind,title,file_name,content_type,current_slot,size,created_at)
        VALUES ('app','file','App','app.txt','text/csv',1,8,0)`);
      sql.exec(
        "INSERT INTO library_addresses VALUES ('file','earlier','app'), ('file','friendly','app'), ('file','other','another')",
      );
      expect(libraryUpload(sql, "app", null)).not.toHaveProperty("address");
      putWire(sql, wire("public", { who: "everyone", targetKind: "card", targetId: "app", level: "view" }));
    });
    return current;
  }
  it("keeps hidden and missing file destinations indistinguishable", async () => {
    const object = await seed();
    for (const who of ["bob", { ...people.ana, preview: true }] as const) {
      const read = (cardId: string) => op(object, who, "state.file_destination", { cardId, _passive: true });
      const hidden = await read("app");
      expect(hidden.body.ok).toBe(false);
      expect(await read("absent")).toEqual(hidden);
    }
  });
  it.each([true, false])(
    "keeps file destination passkey guidance actionable (imported %s)",
    async (imported) => {
      const object = imported ? await migratedFile() : await seed();
      const set = (asks: string | null) =>
        inDb(object, (sql) =>
          putWire(sql, wire("key", { who: "bob", needsPasskey: true, asks, ops: ["files.publish"] })),
        );
      const read = () => op(object, "bob", "state.file_destination", { cardId: "app", _passive: true });
      await set(null);
      expect((await read()).body.error?.code).toBe("passkey");
      await set("ana");
      expect((await read()).body.error?.code).toBe("passkey");
    },
  );
  it.each([false, true])(
    "stops verified library replacement after an alias changes (approved %s)",
    async (approved) => {
      const current = await migratedFile();
      const before = (await op(current, "agent", "state.file_destination", { _passive: true, cardId: "app" }))
        .body.data!;
      const replacement = { expectedRevision: 0, binding: before.binding, size: 6, sha256: "0".repeat(64) };
      const answer = await (
        await request(current, "agent", "/op/files.publish", {
          method: "POST",
          headers: {
            "x-kitshn-request-id": "replace-file",
            [INPUT_HEADER]: JSON.stringify({ cardId: "app", contentType: "text/plain", replacement }),
          },
          body: "report",
        })
      ).json<OpAnswer>();
      expect(answer).toMatchObject({ askId: expect.any(String), requestRecovery: "unavailable" });
      const { askId } = answer;
      const approve = (duration: string) =>
        op(current, "ana", "ask.answer", {
          askId,
          answer: "approve",
          duration,
          targetScope: "card",
          opScope: "op",
        });
      expect((await approve("1h")).body.ok).toBe(false);
      if (approved) expect((await approve("once")).body.ok).toBe(true);
      await inDb(current, (sql) => {
        sql.exec("DELETE FROM library_addresses WHERE name='earlier'");
      });
      expect((await op(current, "agent", "ask.read", { askId })).body.data?.nextAction).toMatchObject({
        kind: "stop",
        reason: "changed",
      });
      if (!approved) expect((await approve("once")).body.ok).toBe(false);
    },
  );
  it.each(["ana", "agent"] as const)(
    "verified library replacement for %s binds bytes, address and revision",
    async (who) => {
      const current = await migratedFile();
      const read = async () =>
        (await op(current, who, "state.file_destination", { _passive: true, cardId: "app" })).body;
      const before = await read();
      expect(before).toMatchObject({
        ok: true,
        data: { kind: "imported", revision: 0, address: "https://files.example.com/friendly/app.txt" },
      });
      const sha256 = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("report"))),
        (x) => x.toString(16).padStart(2, "0"),
      ).join("");
      const replacement = { expectedRevision: 0, binding: before.data?.binding, size: 6, sha256 };
      const send = async (body: string) =>
        (
          await request(current, who, "/op/files.publish", {
            method: "POST",
            headers: {
              [INPUT_HEADER]: JSON.stringify({ cardId: "app", contentType: "text/plain", replacement }),
            },
            body,
          })
        ).json<OpAnswer>();
      const approve = async () => {
        const ask = await send("report");
        expect(ask.askId, JSON.stringify(ask)).toBeTruthy();
        const view = (await op(current, "ana", "ask.read", { askId: ask.askId })).body.data;
        expect(view?.effects).toEqual(
          expect.arrayContaining([
            expect.stringContaining("text/plain"),
            expect.stringContaining("Everyone"),
            expect.stringContaining("app.example.com"),
          ]),
        );
        expect(view?.requestedDuration).toBe("once");
        const answer = await op(current, "ana", "ask.answer", {
          askId: ask.askId,
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        });
        expect(answer.body.ok, JSON.stringify(answer.body)).toBe(true);
        expect(
          (await op(current, who, "ask.read", { askId: ask.askId })).body.data?.nextAction,
        ).toMatchObject({ kind: "retryExact" });
      };
      if (who === "agent") await approve();
      expect((await send("change")).ok).toBe(false);
      expect(await read()).toEqual(before);
      if (who === "agent") await approve();
      if (who === "ana") {
        await runInDurableObject(stub(current), (instance, state) => {
          const bucket = instance.bucket;
          const put = bucket.put.bind(bucket);
          bucket.put = async (...args) => {
            const result = await put(...args);
            bucket.put = put;
            state.storage.sql.exec("UPDATE library_addresses SET name='changed' WHERE name='earlier'");
            return result;
          };
        });
        expect(await send("report")).toMatchObject({ ok: false, error: { code: "refused" } });
        expect((await read()).data?.revision).toBe(0);
        await inDb(current, (sql) => {
          sql.exec("UPDATE library_addresses SET name='earlier' WHERE name='changed'");
        });
      }
      const sent = await send("report");
      expect(sent).toMatchObject({
        ok: true,
        data: { revision: 1, address: before.data?.address, key: "files/app/app.txt" },
      });
      expect(await send("report")).toMatchObject({ ok: false, error: { code: "invalid" } });
      expect(await read()).toMatchObject({ data: { revision: 1 } });
      for (const target of [
        { kind: "host", hostname: "app.example.com", pathname: "/app.txt" },
        { kind: "file", segment: "earlier" },
        { kind: "file", segment: "friendly" },
      ] as const) {
        const resolved = await inDb(current, (sql) =>
          resolveContent(sql, target, { login: null, now: Date.now() }),
        );
        expect(resolved).toMatchObject({ keys: [sent.data?.key] });
      }
      expect(
        await runInDurableObject(
          stub(current),
          (instance) => instance.bucket.objects.get("files/app/app.txt")?.text,
        ),
      ).toBe("report");
    },
  );
  it("rejects an audience change before creating an upload Ask and withholds unsupported imported pages", async () => {
    const current = await migratedFile();
    const read = () => op(current, "agent", "state.file_destination", { _passive: true, cardId: "app" });
    const before = (await read()).body.data!;
    await inDb(current, (sql) =>
      putWire(sql, wire("extra", { targetKind: "card", targetId: "app", who: "bob", level: "view" })),
    );
    const after = (await read()).body.data!;
    expect(after.binding).not.toEqual(before.binding);
    expect(after.revision).toBe(before.revision);
    const response = await request(current, "agent", "/op/files.publish", {
      method: "POST",
      body: "test",
      headers: {
        [INPUT_HEADER]: JSON.stringify({
          cardId: "app",
          contentType: "text/plain",
          replacement: { expectedRevision: 0, binding: before.binding, size: 4, sha256: "0".repeat(64) },
        }),
      },
    });
    expect(await response.json()).toMatchObject({ ok: false, error: { code: "invalid" } });
    await inDb(current, (sql) => {
      sql.exec("UPDATE library SET kind='page',file_name=NULL WHERE id='app'");
    });
    expect((await read()).body.data).toMatchObject({
      kind: "unsupported",
      reason: expect.stringContaining("Imported pages"),
    });
  });
  it("publishes to the object served by the migrated file address", async () => {
    const current = await migratedFile();
    const input = JSON.stringify({ cardId: "app", path: null, contentType: "text/plain" });
    const response = await request(current, "ana", "/op/files.publish", {
      method: "POST",
      body: "replacement",
      headers: { [INPUT_HEADER]: input },
    });
    expect(response.status).toBe(200);
    const served = await inDb(current, (sql) =>
      resolveContent(sql, { kind: "file", segment: "friendly" }, { login: null, now: Date.now() }),
    );
    expect(served.kind).toBe("objects");
    if (served.kind !== "objects") throw new Error("No file");
    const { data } = await response.json<{ data: { key: string; address: string } }>();
    expect(data.address).toBe("https://files.example.com/friendly/app.txt");
    expect(data.key).toEqual(served.keys[0]);
    const publicKey = async () => {
      const answer = await publishedPage(
        ownPages((env as unknown as { RELEASE_BUCKET: R2Bucket }).RELEASE_BUCKET, stub(current).id),
        "app.example.com",
        Date.now,
      );
      return answer?.kind === "public-file" ? answer.key : null;
    };
    await until(async () => (await publicKey()) === data.key);
    const metadata = () =>
      inDb(current, (sql) =>
        sql.exec("SELECT size,content_type,previous_size,previous_type FROM library WHERE id='app'").one(),
      );
    const first = { size: 11, content_type: "text/plain", previous_size: 8, previous_type: "text/csv" };
    expect(await metadata()).toEqual(first);
    const upload = () =>
      request(current, "ana", "/op/files.publish", {
        method: "POST",
        body: "retry",
        headers: { [INPUT_HEADER]: input },
      });
    await runInDurableObject(stub(current), (instance) => {
      instance.bucket.failNextWrite = true;
    });
    expect((await upload()).ok).toBe(false);
    const resolve = () =>
      inDb(current, (sql) =>
        resolveContent(sql, { kind: "file", segment: "friendly" }, { login: null, now: Date.now() }),
      );
    expect(await resolve()).toEqual(served);
    expect(await metadata()).toEqual(first);
    const second = await upload();
    expect(second.status).toBe(200);
    const secondData = await second.json<{ data: { key: string; address: string } }>();
    expect(secondData.data).toEqual({ key: "files/app/app.txt.1", address: data.address });
    await until(async () => (await publicKey()) === secondData.data.key);
    expect(await metadata()).toEqual({
      size: 5,
      content_type: "text/plain",
      previous_size: 11,
      previous_type: "text/plain",
    });
    for (const target of [
      { kind: "host", hostname: "app.example.com", pathname: "/app.txt" },
      { kind: "file", segment: "earlier" },
    ] as const) {
      expect(
        await inDb(current, (sql) => resolveContent(sql, target, { login: null, now: Date.now() })),
      ).toMatchObject({ keys: ["files/app/app.txt.1"] });
    }
    expect(await resolve()).toMatchObject({ keys: ["files/app/app.txt.1"], contentType: "text/plain" });
    expect(
      await runInDurableObject(stub(current), (instance) =>
        instance.bucket.objects.get("files/app/app.txt.1"),
      ),
    ).toEqual({ text: "retry", contentType: "text/plain" });

    expect(
      await runInDurableObject(stub(current), (instance) => instance.bucket.objects.get(served.keys[0]!)),
    ).toEqual({ text: "replacement", contentType: "text/plain" });
  });

  it("publishes and replaces the map's HTML page, then withdraws public and individual access", async () => {
    const current = await seed();
    const hostname = "lunch.example.com";
    const created = await op(current, "ana", "card.create", {
      name: "Lunch",
      roomId: "private",
      placeId: null,
      capabilities: { workload: { driver: "site", hostname, name: "Lunch" } },
    });
    expect(created.body.ok).toBe(true);
    const cardId = String(created.body.data?.cardId);
    const contentType = "text/html; charset=utf-8";
    const publish = (body: string) =>
      request(current, "ana", "/op/files.publish", {
        method: "POST",
        body,
        headers: { [INPUT_HEADER]: JSON.stringify({ cardId, path: "index.html", contentType }) },
      });
    const date = Math.floor(Date.now() / 1000);
    const view = (member?: "ana" | "bob" | "stranger") =>
      inDb(current, (sql) =>
        resolveContent(
          sql,
          { kind: "host", hostname, pathname: "/" },
          {
            now: Date.now(),
            login: member
              ? {
                  email: people[member].externalId,
                  passkey: false,
                  issuedAt: date,
                  expiresAt: date + 3600,
                  token: "test",
                }
              : null,
          },
        ),
      );
    expect((await publish("<p>First</p>")).ok).toBe(true);
    expect((await view()).kind).toBe("private");
    const owner = await view("ana");
    if (owner.kind !== "objects") throw new Error("The owner could not open the first page");
    const key = owner.keys[0]!;
    const stored = () => runInDurableObject(stub(current), (instance) => instance.bucket.objects.get(key));
    expect(await stored()).toEqual({ text: "<p>First</p>", contentType });
    const everyone = await op(current, "ana", "wire.set", share(cardId));
    expect(await view()).toMatchObject({ kind: "objects", public: true });
    expect((await publish("<p>Updated 🍜</p>")).ok).toBe(true);
    expect(await stored()).toEqual({ text: "<p>Updated 🍜</p>", contentType });
    expect((await op(current, "ana", "wire.delete", { wireId: everyone.body.data?.wireId })).body.ok).toBe(
      true,
    );
    expect((await view()).kind).toBe("private");
    const friend = await op(current, "ana", "wire.set", { ...share(cardId), who: "bob" });
    expect(await view("bob")).toEqual(owner);
    expect((await view("stranger")).kind).toBe("private");
    expect((await op(current, "ana", "wire.delete", { wireId: friend.body.data?.wireId })).body.ok).toBe(
      true,
    );
    expect((await view("bob")).kind).toBe("private");
    expect(await view("ana")).toEqual(owner);
  });

  it("creates a single-file site and publishes to its configured address", async () => {
    const current = await seed();
    const create = (workload: JsonObject) =>
      op(current, "ana", "card.create", {
        name: "notes.txt",
        roomId: "team",
        placeId: null,
        capabilities: { workload },
      });
    const old = await create({ driver: "file", hostname: null, name: "notes.txt" });
    expect(old.body.error?.code).toBe("invalid");
    const result = await create({ driver: "site", hostname: "notes.example.com", file: "notes.txt" });
    expect(result.body.ok).toBe(true);
    const cardId = result.body.data?.cardId;
    const input = JSON.stringify({ cardId, path: null, contentType: "text/plain" });
    const update = await request(current, "ana", "/op/files.publish", {
      method: "POST",
      body: "notes",
      headers: { [INPUT_HEADER]: input },
    });
    expect(update.status).toBe(200);
    expect(await update.json()).toMatchObject({
      ok: true,
      data: { address: "https://notes.example.com/notes.txt" },
    });
  });

  it("rechecks static publishing authority after readiness and never uploads during inspection", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        legacyCard({ id: "menu", kind: "site", roomId: "team", placeId: null, body: { hostname: null } }),
      ),
    );
    const input = { cardId: "menu", path: "index.html", contentType: "text/html" };
    const inspect = async () =>
      (await op(object, "ci", "state.readiness", { _passive: true, call: { op: "files.publish", input } }))
        .body.data;
    const upload = (who: Who) =>
      request(object, who, "/op/files.publish", {
        method: "POST",
        headers: { [INPUT_HEADER]: JSON.stringify(input) },
        body: "hello",
      });
    const size = () => runInDurableObject(stub(object), (instance) => instance.bucket.objects.size);
    expect(await inspect()).toMatchObject({ decision: "ready" });
    expect(await inspect()).toMatchObject({ decision: "ready" });
    expect(await size()).toBe(0);
    await inDb(object, (sql) => deleteWire(sql, "w-ci"));
    expect((await upload("ci")).status).toBe(403);
    expect(await inspect()).toMatchObject({ decision: "unavailable" });
    expect(await size()).toBe(0);
    expect((await upload("ana")).status).toBe(200);
    expect(await size()).toBe(1);
  });

  it("streams a raw body into files.publish and records a job for cf-app.deploy", async () => {
    const current = await seed();
    const upload = (headers: Record<string, string>) =>
      request(current, "ana", "/op/files.publish", { method: "POST", body: "hello", headers });
    const input = JSON.stringify({ cardId: "app", path: null, contentType: "text/plain" });
    expect((await upload({})).status).toBe(400);
    const published = await upload({ [INPUT_HEADER]: input });
    expect(await published.json()).toEqual({
      ok: true,
      data: { key: "files/app/app.txt", address: "https://app.example.com/app.txt" },
    });
    expect(
      await runInDurableObject(stub(current), (instance) => instance.bucket.objects.get("files/app/app.txt")),
    ).toEqual({ text: "hello", contentType: "text/plain" });

    const deployed = await op(current, "ana", "cf-app.deploy", {
      cardId: "worker",
      module: "export default {}",
      compatibilityDate: "2026-10-20",
    });
    expect(deployed.body).toEqual({
      ok: true,
      data: { script: "worker", observedVersion: "12345678-aaaa-bbbb-cccc-123456789012" },
    });
    const jobs = await inDb(current, (sql) =>
      sql.exec("SELECT kind, card_id, caller, state FROM jobs").toArray(),
    );
    expect(jobs).toEqual([{ kind: "deploy", card_id: "worker", caller: "ana", state: "succeeded" }]);
  });
});

describe("Cloudflare reconciler", () => {
  it("keeps a pending create in SQLite across reconciler replacement and immediate disable", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), async (_, state) => {
      const sql = state.storage.sql;
      const client = new FakeCloudflare();
      const host = "kit.example.com";
      const settings = { adminHost: host, adminId: "admin", ownerEnabled: true, pauseMode: "off" as const };
      const request = {
        client,
        budget: 4,
        now: Date.now(),
        settings: () => settings,
        inventory: async () => ({
          calls: 2,
          inventory: {
            complete: true,
            fresh: true,
            listing: {
              apps: [{ id: "admin", name: "kitshn admin", domain: host, policies: [] }],
              policies: [],
            },
          },
        }),
      };
      const row = () => sqlCfObjectStore(sql).get("access_policy", ":mcp-oauth:bypass");
      client.put = async () => {
        expect(row()).toMatchObject({ applied: null, error: "Unconfirmed Access creation" });
        throw new Error("stopped mid-create");
      };
      await expect(mcpAccessReconciler(sqlCfObjectStore(sql))(request)).rejects.toThrow("stopped mid-create");
      const before = row();
      settings.ownerEnabled = false;
      expect(await mcpAccessReconciler(sqlCfObjectStore(sql))(request)).toMatchObject({
        status: "blocked",
        calls: 0,
      });
      expect(row()).toEqual(before);
    });
  });
  it.each(["kit.example.com", "kitshn.account.workers.dev"])(
    "preserves reserved SQLite rows during ordinary reconciliation on %s",
    async (adminHost) => {
      const object = await seed();
      await runInDurableObject(stub(object), async (instance, state) => {
        const sql = state.storage.sql;
        const zone = adminHost.endsWith(".workers.dev") ? null : "example.com";
        for (const [kind, key] of [
          ["access_app", ":mcp-oauth"],
          ["access_policy", ":mcp-oauth:bypass"],
        ] as const)
          sql.exec(
            "INSERT INTO cf_objects (kind,key,desired,applied) VALUES (?,?,NULL,?)",
            kind,
            key,
            JSON.stringify({ id: key, aud: "", body: { name: "kitshn mcp oauth" } }),
          );
        const rows = () =>
          ["access_app", "access_policy"]
            .flatMap((kind) => cfObjectsOfKind(sql, kind))
            .filter((row) => row.key.startsWith(":mcp-oauth"));
        const before = rows();
        expect(before).toHaveLength(2);
        await reconcileCloudflare({
          sql,
          graph: loadGraph(sql),
          registry: createRegistry([]),
          now: Date.now(),
          expired: [],
          config: {
            client: instance.cf,
            zone,
            zoneId: zone ? "zone-1" : "",
            adminHost,
            edgeScript: "kitshn",
            tunnelOf: () => null,
            teamName: null,
            reservedHosts: new Set([adminHost]),
          },
        });
        expect(rows()).toEqual(before);
        expect(instance.cf.calls.some((call) => call.id?.startsWith(":mcp-oauth"))).toBe(false);
      });
    },
  );
  it("keeps an existing primary apex Site's route, DNS and Access through upgrade", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), async (instance, state) => {
      const sql = state.storage.sql;
      const hostname = "example.com";
      const saveSite = (body: { hostname?: string }) =>
        putCard(sql, legacyCard({ id: "site", kind: "site", placeId: null, roomId: "lab", body }));
      saveSite({ hostname });
      const registry = createRegistry([filesPlugin({ bucket: instance.bucket, cards: sqlCards(sql) })]);
      const reconcile = (zone: string | null) =>
        reconcileCloudflare({
          sql,
          graph: loadGraph(sql),
          registry,
          now: Date.now(),
          expired: [],
          config: {
            client: instance.cf,
            zone,
            zoneId: "zone-1",
            edgeScript: "kitshn",
            tunnelOf: () => null,
            teamName: null,
            reservedHosts: new Set(["kit.example.com"]),
          },
        });
      // Seed applied objects under the old R2 behavior, which skipped the tunnel zone check.
      await reconcile(null);
      const applied = () =>
        CF_KINDS.flatMap((kind) => cfObjectsOfKind(sql, kind)).filter(
          ({ key, applied }) => applied !== null && (key === hostname || key.startsWith("site:")),
        );
      const before = applied();
      expect(new Set(before.map(({ kind }) => kind))).toEqual(
        new Set(["worker_route", "dns", "access_app", "access_policy"]),
      );
      instance.cf.take();
      await reconcile("EXAMPLE.com");
      expect(instance.cf.take()).toEqual([]);
      expect(applied()).toEqual(before);
      saveSite({});
      await reconcile("example.com");
      expect(applied()).toEqual([]);
    });
  });

  it("counts an old Worker as free once its card runs as a Site", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), async (instance, state) => {
      const sql = state.storage.sql;
      // Cards from kitshn 2 keep their ids, so the default script name of each is its old Worker.
      const card = { placeId: null, roomId: "lab" };
      const hostname = "moved.example.com";
      putCard(sql, legacyCard({ ...card, id: "folder-moved", kind: "site", body: { hostname } }));
      const script = "kitshn-folder-live";
      putCard(
        sql,
        legacyCard({ ...card, id: "folder-live", kind: "cf-app", body: { script, hostnames: [] } }),
      );
      const free: Record<string, boolean> = {};
      const put = instance.cf.put.bind(instance.cf);
      instance.cf.put = (...args: Parameters<CfApiClient["put"]>) => {
        const [request, id, , recovery] = args;
        if (request.kind === "dns" && request.key === hostname)
          for (const name of ["kitshn-folder-moved", script]) free[name] = recovery!.unclaimed(name);
        return put(request, id);
      };
      await reconcileCloudflare({
        sql,
        graph: loadGraph(sql),
        registry: createRegistry([filesPlugin({ bucket: instance.bucket, cards: sqlCards(sql) })]),
        now: Date.now(),
        expired: [],
        config: {
          client: instance.cf,
          zone: "example.com",
          zoneId: "zone-1",
          edgeScript: "kitshn",
          tunnelOf: () => null,
          teamName: null,
          reservedHosts: new Set(["kit.example.com"]),
        },
      });
      expect(free).toEqual({ "kitshn-folder-moved": true, [script]: false });
    });
  });

  it("runs after a Wire edit and not after a layout edit", async () => {
    const object = await seed();
    const changed = await op(object, "ana", "wire.set", {
      ...timedWire(Date.now() + HOUR),
      endsAt: null,
    });
    expect(changed.body.ok).toBe(true);
    await until(async () => (await cfCalls(object)).length > 0);
    await settled(object);
    expect(await cfTake(object)).toEqual(
      expect.arrayContaining(["put access_policy", "put access_app", "put dns", "put worker_route"]),
    );

    const layout = await request(object, "ana", "/api/layout", {
      method: "PUT",
      body: JSON.stringify({ scope: "map", body: { team: { x: 1, y: 2 } } }),
    });
    expect(layout.status).toBe(200);
    expect(await alarmAt(object)).toBe(await maintenanceAlarm(object));
    expect(await cfTake(object)).toEqual([]);
    const state = (await (await request(object, "ana", "/api/state")).json()) as V3State;
    expect(state.uiLayout).toEqual({ map: { team: { x: 1, y: 2 } } });
    expect(
      (await request(object, "ana", "/api/layout", { method: "PUT", body: JSON.stringify({ scope: "" }) }))
        .status,
    ).toBe(400);
  });

  it("clears worker_route backoff immediately when cf-app.deploy uploads the script", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        legacyCard({
          id: "worker",
          kind: "cf-app",
          placeId: null,
          roomId: "team",
          body: { script: "worker", hostnames: ["worker.example.com"] },
        }),
      ),
    );
    // Simulate a first reconcile running before the Worker script exists (e.g. right after preview_ensure):
    // Access and DNS succeed, while worker_route fails 400 and enters the 1-hour backoff.
    await runInDurableObject(stub(object), (instance) => {
      instance.cf.fail((call) => call.op === "put" && call.kind === "worker_route", 400);
    });
    expect((await op(object, "ana", "card.set_data", { cardId: "worker", notes: "x" })).body.ok).toBe(true);
    await until(async () =>
      (await inDb(object, (sql) => cfObjectsOfKind(sql, "worker_route"))).some(
        (row) => row.key === "worker.example.com" && row.retryAt !== null && row.applied === null,
      ),
    );
    await cfTake(object);

    // Once cf-app.deploy finishes uploading the script, it clears the backoff and retries worker_route at once
    // instead of leaving the hostname returning 522 for an hour.
    await runInDurableObject(stub(object), (instance) => {
      instance.cf.heal();
    });
    const deployed = await op(object, "ana", "cf-app.deploy", {
      cardId: "worker",
      module: "export default {}",
      compatibilityDate: "2026-10-20",
      hostnames: ["worker.example.com"],
    });
    expect(deployed.body.ok).toBe(true);
    await until(async () =>
      (await inDb(object, (sql) => cfObjectsOfKind(sql, "worker_route"))).some(
        (row) => row.key === "worker.example.com" && row.applied !== null && row.error === null,
      ),
    );
    expect(await cfTake(object)).toContain("put worker_route");
  });
});

describe("demo seed and /api/state", () => {
  const owner = { verifier: "person", externalId: DEMO_OWNER_EMAIL };

  async function demo() {
    const name = crypto.randomUUID();
    await runInDurableObject(stub(name), async (_, state) =>
      seedDemoV3(state.storage, Date.now(), await askBindingKey(state.storage.sql, TEST_MASTER_KEY)),
    );
    return name;
  }

  it("seeds a valid map that passes K-105, with a timed Wire, an asks Wire and two pending Asks", async () => {
    const object = await demo();
    const response = await request(object, owner, "/api/state");
    expect(response.status).toBe(200);
    const state = (await response.json()) as V3State;
    expect(Object.keys(state).sort()).toEqual(
      [
        "cardAlerts",
        "cardHealth",
        "cardIssues",
        "cards",
        "connections",
        "liveMachines",
        "memberEdges",
        "members",
        "admin",
        "pauseMode",
        "pageClosures",
        "pendingAsksCount",
        "placements",
        "recipeCards",
        "storesRevision",
        "recipeNeeds",
        "rooms",
        "siteMeta",
        "siteReleases",
        "emptySites",
        "reservedSites",
        "canSwitchIdentity",
        "siteStorageBound",
        "uiLayout",
        "wires",
        "viewer",
      ].sort(),
    );
    expect(state).toMatchObject({
      connections: Object.fromEntries(
        state.cards
          .filter(isMachineCard)
          .map((card) => [card.id, { agent: "disconnected", tunnel: null, generation: null }]),
      ),
    });
    expect(state.siteReleases).toEqual({});
    const input = { rooms: state.rooms, cards: state.cards, wires: state.wires, members: state.members };
    expect(validateGraph(input)).toEqual([]);
    expect(checkK105(buildGraph(input), Date.now()).ok).toBe(true);
    expect(state.rooms.map((room) => room.name).sort()).toEqual([
      "Databases",
      "Dev",
      "Family",
      "Private",
      "Prod",
      "kitshn",
    ]);
    expect(state.wires.some((each) => each.endsAt !== null)).toBe(true);
    expect(state.wires.some((each) => each.asks === "owner")).toBe(true);
    // The edges of the sets that the demo made; the automated sets (`all:people`) keep their own.
    const automated = new Set(
      state.members.flatMap((member) =>
        member.kind === "set" && member.managedBy !== undefined ? [member.id] : [],
      ),
    );
    expect(state.memberEdges.filter((edge) => !automated.has(edge.setId as MemberId))).toHaveLength(2);
    expect(state.pendingAsksCount).toBe(2);
    expect(state.pauseMode).toBe("off");
    expect(state.admin).toBe(true);
  });

  it("serves the map to people only, and refuses a second seed", async () => {
    const object = await demo();
    const agent = { verifier: "token", externalId: "groceries-agent.access" };
    expect((await request(object, agent, "/api/state")).status).toBe(403);
    await expect(
      runInDurableObject(stub(object), async (_, state) =>
        seedDemoV3(state.storage, Date.now(), await askBindingKey(state.storage.sql, TEST_MASTER_KEY)),
      ),
    ).rejects.toThrow("empty store");
  });

  it("seeds Asks whose approved re-send runs (K-1714)", async () => {
    const object = await demo();
    const agent = { verifier: "token", externalId: "groceries-agent.access" };
    const once = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    const { review } = (await (
      await request(object, owner, "/api/asks/ask-groceries-public")
    ).json()) as AskView;
    expect(
      (await op(object, owner, "ask.answer", { askId: "ask-groceries-public", ...once, review })).body.ok,
    ).toBe(true);
    const resent = await op(object, agent, "card.set_data", {
      cardId: "groceries",
      notes: "Shared with the family for the weekend.",
    });
    expect(resent.body.ok).toBe(true);
  });
});

describe("everyone", () => {
  /** A request with no login, or with the login of `who`. */
  const fetchAs = (object: string, path: string, init: RequestInit = {}, who?: Who) =>
    worker.fetch(
      new Request(`https://kit.example.com${path}`, {
        ...init,
        headers: {
          [TEST_OBJECT_HEADER]: object,
          ...(who === undefined ? {} : { [TEST_IDENTITY_HEADER]: JSON.stringify(identityOf(who)) }),
          ...Object.fromEntries(new Headers(init.headers)),
        },
      }),
      testEnv,
    );
  const publicOp = async (object: string, name: string, input: unknown, who?: Who) => {
    const response = await fetchAs(
      object,
      `/public/op/${name}`,
      { method: "POST", body: JSON.stringify(input) },
      who,
    );
    return { status: response.status, body: (await response.json()) as OpAnswer };
  };
  /** `everyone` views `app` and may set data on `worker`. */
  const seedPublic = async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putWire(
        sql,
        wire("w-everyone-app", { targetKind: "card", targetId: "app", who: "everyone", level: "view" }),
      );
      putWire(
        sql,
        wire("w-everyone-note", {
          targetKind: "card",
          targetId: "worker",
          who: "everyone",
          ops: ["card.set_data"],
        }),
      );
    });
    return object;
  };

  it("answers 401 with no login on every route but /public/op, also when everyone holds Wires", async () => {
    const object = await seedPublic();
    const post = { method: "POST", body: JSON.stringify({ cardId: "worker", notes: "x" }) };
    // `/` and `/ask/<id>` are static assets served behind Access; every kernel data/op route rejects unauthenticated calls.
    for (const [path, init] of [
      ["/api/state", {}],
      ["/api/cards/app/meta", {}],
      ["/api/asks/pending", {}],
      ["/asks/any", {}],
      ["/api/changes", {}],
      ["/api/history", {}],
      ["/op/card.set_data", post],
      ["/op/passkey/card.set_data", post],
    ] as const)
      expect((await fetchAs(object, path, init)).status, path).toBe(401);
  });

  it("runs /public/op as everyone, whatever token it carries, and never its passkey path", async () => {
    const object = await seedPublic();
    const ran = await publicOp(object, "card.set_data", { cardId: "worker", notes: "x" });
    expect([ran.status, ran.body.ok]).toEqual([200, true]);
    // A refusal (and a missing card id) names nothing of the map.
    for (const cardId of ["app", "no-such-card"]) {
      const refused = await publicOp(object, "card.set_data", { cardId, notes: "x" });
      expect([refused.status, refused.body.error?.message], cardId).toEqual([
        403,
        "Everyone holds no such call. Sign in and call /op instead.",
      ]);
    }
    // The login of ana does not count on /public/op: the call runs as everyone.
    expect((await publicOp(object, "card.set_data", { cardId: "app", notes: "y" }, "ana")).status).toBe(403);
    const passkey = await fetchAs(object, "/public/op/passkey/card.set_data", { method: "POST", body: "{}" });
    expect(passkey.status).toBe(403);
    // A signed-in person holds the grants of everyone too, on /op with their own identity.
    expect((await op(object, "bob", "card.set_data", { cardId: "worker", notes: "z" })).body.ok).toBe(true);
    const bobState = (await (await request(object, "bob", "/api/state")).json()) as V3State;
    expect(bobState.cards.map((card) => card.id).sort()).toEqual(["app", "site", "worker"]);
  });

  it("refuses /public/op in Lockdown, before Access drops its Bypass", async () => {
    const object = await seedPublic();
    expect((await op(object, "ana", "pause.set", { paused: true, lockdown: true })).body.ok).toBe(true);
    const locked = await publicOp(object, "card.set_data", { cardId: "worker", notes: "x" });
    expect([locked.status, locked.body.error?.code]).toEqual([423, "paused"]);
  });

  it("isolates identical anonymous calls and spends only the original continuation once", async () => {
    const object = await seed();
    await inDb(object, (sql) => putWire(sql, wire("public-ask", { who: "everyone", asks: "ana" })));
    const input = { cardId: "vault", notes: "anon" };
    const call = (token?: string) => publicOp(object, "card.set_data", { ...input, _continuation: token });
    const first = (await call()).body;
    const second = (await call()).body;
    expect(first.continuation).toHaveLength(36);
    expect(second.askId).not.toBe(first.askId);
    expect((await call(first.continuation)).body).toEqual(first);
    expect(JSON.stringify(await inDb(object, (sql) => getAsk(sql, first.askId!)))).not.toContain(
      first.continuation,
    );
    const approve = { askId: first.askId, answer: "approve", targetScope: "card", opScope: "op" };
    expect((await op(object, "ana", "ask.answer", { ...approve, duration: "1h" })).status).toBe(400);
    expect((await op(object, "ana", "ask.answer", { ...approve, duration: "once" })).status).toBe(200);
    expect((await call(second.continuation)).status).toBe(202);
    expect((await call()).status).toBe(202);
    expect((await call(first.continuation)).status).toBe(200);
    expect((await call(first.continuation)).status).toBe(403);
  });

  it("asks everyone: a signed-in member who holds the call reads and answers it, everyone never does", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putWire(sql, wire("w-bob-asks", { targetKind: "card", targetId: "app", who: "bob", asks: "everyone" }));
      // A Wire of everyone that asks ana: a timed approval of it needs no passkey.
      putWire(
        sql,
        wire("w-everyone-asks", { targetKind: "card", targetId: "vault", who: "everyone", asks: "ana" }),
      );
    });
    const asked = await op(object, "bob", "card.set_data", { cardId: "app", notes: "x" });
    const askId = String(asked.body.askId);
    expect(asked.status).toBe(202);
    const pending = async (who: Who) =>
      (
        (await (await request(object, who, "/api/asks/pending")).json()) as { asks: { id: string }[] }
      ).asks.map((ask) => ask.id);
    // ana holds the call through team; the stranger holds nothing, so the Ask is not theirs to see.
    expect(await pending("ana")).toEqual([askId]);
    expect(await pending("stranger")).toEqual([]);
    expect((await op(object, "ana", "ask.read", { askId })).body.ok).toBe(true);
    expect((await op(object, "stranger", "ask.read", { askId })).body.error?.code).toBe("not-found");
    // everyone neither reads, nor denies, nor cancels an Ask (all masked as fixed 403 on /public/op).
    expect((await publicOp(object, "ask.read", { askId })).status).toBe(403);
    expect((await publicOp(object, "ask.answer", { askId, answer: "deny" })).status).toBe(403);
    expect((await publicOp(object, "ask.cancel", { askId })).status).toBe(403);
    // An anonymous Ask never appears in another visitor's `/public/op/state.read` `myAsks`.
    const anonAsk = await publicOp(object, "card.set_data", { cardId: "vault", notes: "anon" });
    expect(anonAsk.status).toBe(202);
    const anonState = await publicOp(object, "state.read", {});
    expect(anonState.status).toBe(200);
    expect((anonState.body.data as { myAsks?: unknown[] })?.myAsks).toEqual([]);
    const other = await op(object, "bob", "card.set_data", { cardId: "app", notes: "no" });
    expect((await op(object, "ana", "ask.answer", { askId: other.body.askId, answer: "deny" })).body.ok).toBe(
      true,
    );
    expect((await op(object, "stranger", "ask.answer", { askId, answer: "deny" })).body.error?.code).toBe(
      "refused",
    );
    const approve = { answer: "approve", duration: "1h", targetScope: "card", opScope: "op" };
    expect((await op(object, "ana", "ask.answer", { askId, ...approve })).body.ok).toBe(true);
    expect((await op(object, "bob", "card.set_data", { cardId: "app", notes: "x" })).body.ok).toBe(true);
    const second = await op(object, "bob", "card.set_data", { cardId: "app", notes: "y" });
    expect(second.body.ok).toBe(true);

    const strangerAsk = await op(object, "stranger", "card.set_data", {
      cardId: "vault",
      notes: "x",
    });
    const answered = await op(object, "ana", "ask.answer", { askId: strangerAsk.body.askId, ...approve });
    const granted = await inDb(object, (sql) =>
      getWire(sql, (answered.body.data!.grants as { wireIds: string[] }).wireIds[0]!),
    );
    expect(granted).toMatchObject({ who: "stranger", targetId: "vault", needsPasskey: false });
  });

  it("keeps the built-in everyone Member as it is", async () => {
    const object = await seed();
    const set = (input: object) => op(object, "ana", "member.set", { name: "Anyone", ...input });
    expect((await set({ memberId: "everyone", kind: "set", memberIds: [] })).body.error?.code).toBe(
      "invalid",
    );
    expect(
      (await set({ memberId: null, kind: "leaf", verifier: "everyone", externalId: "anyone" })).body.error
        ?.code,
    ).toBe("invalid");
    // A set may hold everyone, as any other Member.
    expect((await set({ memberId: null, kind: "set", memberIds: ["everyone", "bob"] })).body.ok).toBe(true);
    expect(await inDb(object, (sql) => getMember(sql, "everyone"))).toMatchObject({ verifier: "everyone" });
  });

  it("clears the everyone Wire of a card that moves into Private, and Undo brings it back", async () => {
    const object = await seed();
    const shared = await op(object, "ana", "wire.set", share("app"));
    const wireId = String(shared.body.data?.wireId);
    const moved = await op(object, "ana", "card.move", { cardId: "app", toRoomId: PRIVATE_ROOM_ID });
    expect(await inDb(object, (sql) => getWire(sql, wireId))).toBeNull();
    expect((await op(object, "ana", "change.undo", { changeId: moved.body.data?.changeId })).body.ok).toBe(
      true,
    );
    expect(await inDb(object, (sql) => getWire(sql, wireId))).toMatchObject({ who: "everyone" });
  });
});

describe("identities", () => {
  const setIdentity = (object: string, memberId: string | null, leafIds: string[]) =>
    op(object, "ana", "member.set", { memberId, name: "Ana", kind: "identity", leafIds });

  it("stores an identity of leaves, keeps each leaf in one, and shows its edges in /api/state", async () => {
    const object = await seed();
    const made = await setIdentity(object, null, ["ana", "agent"]);
    expect(made.body.ok, JSON.stringify(made.body)).toBe(true);
    const id = String(made.body.data?.memberId);
    expect(await inDb(object, (sql) => [getMember(sql, id)?.kind, membersOf(sql, id)])).toEqual([
      "identity",
      ["agent", "ana"],
    ]);
    const taken = await setIdentity(object, null, ["agent"]);
    expect(taken.body.error).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("identity Ana"),
    });
    await inDb(object, (sql) => putMember(sql, { id: "crew", kind: "set", body: { name: "crew" } }));
    for (const leafIds of [["crew"], ["everyone"], [id]])
      expect((await setIdentity(object, id, leafIds)).body.error?.code).toBe("invalid");
    expect((await setIdentity(object, id, ["ghost"])).body.error?.code).toBe("not-found");
    // A set may hold an identity; a member keeps its kind.
    expect(
      (
        await op(object, "ana", "member.set", {
          memberId: "crew",
          name: "crew",
          kind: "set",
          memberIds: [id],
        })
      ).body.ok,
    ).toBe(true);
    expect(
      (await op(object, "ana", "member.set", { memberId: id, name: "Ana", kind: "set", memberIds: [] })).body
        .error?.code,
    ).toBe("invalid");
    const state = (await (await request(object, "ana", "/api/state")).json()) as V3State;
    expect(state.memberEdges).toEqual(
      expect.arrayContaining([
        { setId: id, memberId: "ana" },
        { setId: id, memberId: "agent" },
        { setId: "crew", memberId: id },
      ]),
    );
  });

  it("refuses to take the last owner out of an owner identity (K-105), and deletes an identity with Undo", async () => {
    const object = await seed();
    const id = String((await setIdentity(object, null, ["ana"])).body.data?.memberId);
    await inDb(object, (sql) => {
      putWire(sql, wire("w-me", { targetId: KITSHN_ROOM_ID, who: id }));
      sql.exec("DELETE FROM wires WHERE id = 'w-owner'");
    });
    expect((await setIdentity(object, id, [])).body.error?.code).toBe("k105");
    expect((await op(object, "ana", "member.delete", { memberId: id })).body.error?.code).toBe("k105");

    await inDb(object, (sql) => putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID })));
    const deleted = await op(object, "ana", "member.delete", { memberId: id });
    expect(deleted.body.ok, JSON.stringify(deleted.body)).toBe(true);
    expect(
      await inDb(object, (sql) => [getMember(sql, id), getWire(sql, "w-me"), getMember(sql, "ana")?.kind]),
    ).toEqual([null, null, "leaf"]);
    expect((await op(object, "ana", "change.undo", { changeId: deleted.body.data?.changeId })).body.ok).toBe(
      true,
    );
    expect(await inDb(object, (sql) => [membersOf(sql, id), getWire(sql, "w-me")?.who])).toEqual([
      ["ana"],
      id,
    ]);
  });
});

describe("member.delete", () => {
  /** The seed plus the set `crew` (bob, ci) inside the set `family`, and a Wire of `crew` on `lab`. */
  async function seedSets() {
    const object = await seed();
    await inDb(object, (sql) => {
      putMember(sql, { id: "crew", kind: "set", body: { name: "crew" } });
      addMemberEdge(sql, "crew", "bob");
      addMemberEdge(sql, "crew", "ci");
      putMember(sql, { id: "family", kind: "set", body: { name: "family" } });
      addMemberEdge(sql, "family", "crew");
      putWire(sql, wire("w-crew", { targetId: "lab", who: "crew", level: "view" }));
    });
    return object;
  }

  it("deletes a leaf with its Wires and set edges, and Undo brings all of them back", async () => {
    const object = await seedSets();
    const deleted = await op(object, "ana", "member.delete", { memberId: "bob" });
    expect(deleted.body.ok).toBe(true);
    expect(
      await inDb(object, (sql) => ({
        member: getMember(sql, "bob"),
        wire: getWire(sql, "w-lab"),
        crew: membersOf(sql, "crew"),
      })),
    ).toEqual({ member: null, wire: null, crew: ["ci"] });

    const undone = await op(object, "ana", "change.undo", { changeId: deleted.body.data?.changeId });
    expect(undone.body.ok).toBe(true);
    expect(
      await inDb(object, (sql) => ({
        member: (getMember(sql, "bob") as { externalId?: string } | null)?.externalId,
        wire: getWire(sql, "w-lab")?.who,
        crew: [...membersOf(sql, "crew")].sort(),
      })),
    ).toEqual({ member: "bob@example.com", wire: "bob", crew: ["bob", "ci"] });
  });

  it("deletes a set with its Wires and strips it from the sets that hold it", async () => {
    const object = await seedSets();
    expect((await op(object, "ana", "member.delete", { memberId: "crew" })).body.ok).toBe(true);
    expect(
      await inDb(object, (sql) => ({
        crew: getMember(sql, "crew"),
        wire: getWire(sql, "w-crew"),
        family: membersOf(sql, "family"),
        bob: getMember(sql, "bob")?.kind,
      })),
    ).toEqual({ crew: null, wire: null, family: [], bob: "leaf" });
  });

  it("keeps everyone, a machine with a place card, and a Member that approves a Wire", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putCard(
        sql,
        legacyCard({ id: "vps", kind: "place", placeId: null, roomId: PRIVATE_ROOM_ID, body: {} }),
      );
      putMember(sql, {
        id: "vps-leaf",
        kind: "leaf",
        verifier: "place",
        externalId: "vps",
        body: { name: "vps" },
      });
    });
    const refusal = async (memberId: string) =>
      (await op(object, "ana", "member.delete", { memberId })).body.error;
    expect((await refusal("everyone"))?.code).toBe("invalid");
    expect((await refusal("vps-leaf"))?.message).toContain("Remove the machine");
    // The agent's Wire w-agent asks ana.
    expect((await refusal("ana"))?.message).toContain("w-agent");
    expect((await refusal("nobody"))?.code).toBe("not-found");
    expect(
      await inDb(object, (sql) => (getMember(sql, "ana") as { externalId?: string } | null)?.externalId),
    ).toBe("ana@example.com");
  });

  it("refuses to delete the last permanent owner (K-105) and needs control on the top Room", async () => {
    const object = await seed();
    expect((await op(object, "ana", "wire.delete", { wireId: "w-agent" })).body.ok).toBe(true);
    expect((await op(object, "ana", "member.delete", { memberId: "ana" })).body.error?.code).toBe("k105");
    expect(await inDb(object, (sql) => getWire(sql, "w-owner"))).toMatchObject({ who: "ana" });
    const asBob = await op(object, "bob", "member.delete", { memberId: "ci" });
    expect(asBob.body.ok).toBe(false);
    expect(await inDb(object, (sql) => getMember(sql, "ci"))).not.toBeNull();
  });

  it("refuses a token and the last leaf of a set that approves a Wire", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putMember(sql, { id: "approvers", kind: "set", body: { name: "approvers" } });
      addMemberEdge(sql, "approvers", "bob");
      putWire(sql, wire("w-asked", { targetId: "lab", who: "ci", level: "view", asks: "approvers" }));
    });
    const refusal = async (memberId: string) =>
      (await op(object, "ana", "member.delete", { memberId })).body.error?.message;
    expect(await refusal("agent")).toContain("device.revoke");
    expect(await refusal("bob")).toContain("w-asked");
    expect(await inDb(object, (sql) => membersOf(sql, "approvers"))).toEqual(["bob"]);
  });

  it("undoes the Undo of a delete, so the Member is gone again", async () => {
    const object = await seedSets();
    const deleted = await op(object, "ana", "member.delete", { memberId: "bob" });
    const undone = await op(object, "ana", "change.undo", { changeId: deleted.body.data?.changeId });
    expect(undone.body.ok).toBe(true);
    const again = await op(object, "ana", "change.undo", { changeId: undone.body.data?.changeId });
    expect(again.body.ok).toBe(true);
    expect(await inDb(object, (sql) => [getMember(sql, "bob"), getWire(sql, "w-lab")])).toEqual([null, null]);
  });

  it("refuses an Undo that a later change made impossible, as invalid", async () => {
    const undoCode = async (object: string, changeId: unknown) =>
      (await op(object, "ana", "change.undo", { changeId })).body.error;

    // The identity of the deleted leaf belongs to a new Member now.
    const taken = await seedSets();
    const bob = await op(taken, "ana", "member.delete", { memberId: "bob" });
    const remade = await op(taken, "ana", "member.set", {
      memberId: null,
      name: "Bob again",
      kind: "leaf",
      verifier: "person",
      externalId: "bob@example.com",
    });
    expect(remade.body.ok).toBe(true);
    expect(await undoCode(taken, bob.body.data?.changeId)).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("bob@example.com"),
    });

    // A member of the deleted set is gone.
    const child = await seedSets();
    const crew = await op(child, "ana", "member.delete", { memberId: "crew" });
    expect((await op(child, "ana", "member.delete", { memberId: "ci" })).body.ok).toBe(true);
    expect(await undoCode(child, crew.body.data?.changeId)).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("ci"),
    });

    // The card of a deleted Wire is gone.
    const card = await seed();
    await inDb(card, (sql) =>
      putWire(sql, wire("w-site", { targetKind: "card", targetId: "site", who: "ci" })),
    );
    const ci = await op(card, "ana", "member.delete", { memberId: "ci" });
    expect((await op(card, "ana", "card.delete", { cardId: "site" })).body.ok).toBe(true);
    expect(await undoCode(card, ci.body.data?.changeId)).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("site"),
    });
  });

  it("runs during a Pause, since it only lowers access", async () => {
    const object = await seed();
    expect((await op(object, "ana", "pause.set", { paused: true })).body.ok).toBe(true);
    expect((await op(object, "ana", "member.delete", { memberId: "ci" })).body.ok).toBe(true);
  });
});

describe("Lockdown (K-1504)", () => {
  it("closes the cards that everyone views behind Access, keeps ops lowered, and shows the mode in /api/state", async () => {
    const object = await seed();
    expect((await op(object, "ana", "wire.set", share("app"))).body.ok).toBe(true);
    await settled(object);
    const policies = () =>
      inDb(object, (sql) =>
        cfObjectsOfKind(sql, "access_policy")
          .filter((row) => row.key.startsWith("app:") && row.desired !== null)
          .map((row) => row.key),
      );
    expect(await policies()).toEqual(["app:bypass"]);

    const bad = await op(object, "ana", "pause.set", { paused: false, lockdown: true });
    expect([bad.status, bad.body.error?.code]).toEqual([400, "invalid"]);
    expect((await op(object, "ana", "pause.set", { paused: true, lockdown: true })).body).toEqual({
      ok: true,
      data: { paused: true },
    });
    const state = (await (await request(object, "ana", "/api/state")).json()) as V3State;
    expect(state.pauseMode).toBe("lockdown");
    expect((await op(object, "ana", "wire.set", share("site"))).status).toBe(423);
    await settled(object);
    expect(await policies()).toEqual(["app:people"]);

    expect((await op(object, "ana", "pause.set", { paused: false })).body.ok).toBe(true);
    await settled(object);
    expect(await policies()).toEqual(["app:bypass"]);
    const after = (await (await request(object, "ana", "/api/state")).json()) as V3State;
    expect(after.pauseMode).toBe("off");
  });
});

describe("admin and the Private room", () => {
  it("lets an owner of admin move a card out of Private, and nobody else", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(sql, legacyCard({ id: "secret", kind: "file", placeId: null, roomId: "private", body: {} })),
    );
    const move = { cardId: "secret", toRoomId: "lab" };
    expect(
      (await op(object, "bob", "card.move", move, { passkeyRoute: true, passkeyApp: true })).body.error?.code,
    ).toBe("refused");
    expect((await op(object, "ana", "card.move", { cardId: "secret", toRoomId: "team" })).body.ok).toBe(true);
    expect((await inDb(object, (sql) => getCard(sql, "secret")))?.roomId).toBe("team");
  });

  it("lets an owner of admin create and manage an unwired Room, and names missing targets in refusals", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        legacyCard({
          id: "proxy",
          kind: "claude-proxy",
          placeId: null,
          roomId: "private",
          body: { title: "Claude Proxy" },
        }),
      ),
    );
    const created = await op(object, "ana", "room.create", {
      name: "Agents",
      parentRoomId: null,
    });
    expect(created.body.ok).toBe(true);
    const roomId = (created.body.data as { roomId: string }).roomId;

    // Non-viewer refusal keeps Private titles opaque; a viewer lacking control sees the card title and Room name.
    const opaque = await op(object, "bob", "card.move", { cardId: "proxy", toRoomId: roomId });
    expect(opaque.body.error?.code).toBe("refused");
    expect(opaque.body.error?.message).not.toContain("Claude Proxy");
    expect(opaque.body.error?.message).toContain("card:proxy");

    await inDb(object, (sql) => {
      putWire(sql, wire("w-proxy-bob", { targetKind: "card", targetId: "proxy", who: "bob", level: "view" }));
      putWire(sql, wire("w-agents-bob", { targetKind: "room", targetId: roomId, who: "bob", level: "view" }));
    });
    const denied = await op(object, "bob", "card.move", { cardId: "proxy", toRoomId: roomId });
    expect(denied.body.error?.code).toBe("refused");
    expect(denied.body.error?.message).toContain('"Claude Proxy" (card:proxy)');
    expect(denied.body.error?.message).toContain(`Room "Agents" (room:${roomId})`);

    // Full admin can move a card from Private into the brand-new unwired Room without an extra Room Wire.
    const moved = await op(object, "ana", "card.move", { cardId: "proxy", toRoomId: roomId });
    expect(moved.body.ok).toBe(true);
    expect((await inDb(object, (sql) => getCard(sql, "proxy")))?.roomId).toBe(roomId);
  });

  it("lets only an owner of admin write the shared layout", async () => {
    const object = await seed();
    const put = (who: Who) =>
      request(object, who, "/api/layout", {
        method: "PUT",
        body: JSON.stringify({ scope: "map", body: {} }),
      });
    expect((await put("bob")).status).toBe(403);
    expect((await put("ana")).status).toBe(200);
  });
});

describe("rich askView", () => {
  it("names the caller, target and approver, and keeps the intent, the windows and who answered", async () => {
    const object = await seed();
    const asked = await request(object, "agent", "/op/card.set_data", {
      method: "POST",
      body: JSON.stringify({ cardId: "app", notes: "x" }),
      headers: {
        [INTENT_HEADER]: encodeURIComponent("Share the build — for the review"),
        [ASK_DURATION_HEADER]: "1h",
      },
    });
    const { askId } = (await asked.json()) as OpAnswer;
    const view = async (who: Who) =>
      (await (await request(object, who, `/api/asks/${askId}`)).json()) as AskView;
    expect(await view("ana")).toMatchObject({
      callerName: "agent",
      callerVerifier: "token",
      cardId: "app",
      cardName: "app.txt",
      roomId: "team",
      roomName: "team",
      intent: "Share the build — for the review",
      requestedDuration: "1h",
      approverName: "ana",
      answeredBy: null,
      chosenDuration: null,
      state: "pending",
    });
    const pending = (await (await request(object, "ana", "/api/asks/pending")).json()) as { asks: AskView[] };
    expect(pending.asks.map((ask) => ask.callerName)).toEqual(["agent"]);
    // `/api/asks/mine` lists the Asks of the caller only.
    const ownBefore = (await (await request(object, "agent", "/api/asks/mine")).json()) as {
      asks: AskView[];
    };
    expect(ownBefore.asks.map((ask) => ask.id)).toEqual([askId]);
    const anaOwn = (await (await request(object, "ana", "/api/asks/mine")).json()) as { asks: AskView[] };
    expect(anaOwn.asks).toEqual([]);
    const approve = { askId, answer: "approve", duration: "15m", targetScope: "card", opScope: "op" };
    expect((await op(object, "ana", "ask.answer", approve)).body.ok).toBe(true);
    expect(await view("agent")).toMatchObject({
      state: "approved",
      answeredBy: "ana",
      answeredByName: "ana",
      chosenDuration: "15m",
    });

    const mine = async (who: Who) =>
      ((await (await request(object, who, "/api/asks/mine")).json()) as { asks: AskView[] }).asks;
    // The approved Ask is no longer pending, so the caller's list is empty again.
    expect(await mine("agent")).toEqual([]);

    const badDuration = await request(object, "agent", "/op/card.set_data", {
      method: "POST",
      body: JSON.stringify({ cardId: "site", notes: "x" }),
      headers: { [ASK_DURATION_HEADER]: "2h" },
    });
    expect(badDuration.status).toBe(400);
  });

  it("says when the approver's own answer needs a passkey, though the caller's Wire does not", async () => {
    const object = await seed();
    const asked = await op(object, "agent", "card.delete", { cardId: "app" });
    const askId = String(asked.body.askId);
    const needsPasskey = async () =>
      ((await (await request(object, "ana", `/api/asks/${askId}`)).json()) as AskView).needsPasskey;
    expect(await needsPasskey()).toBe(false);
    // ana's Wires on `team` and the top Room now need a passkey; the agent's pending Wire still does not.
    await inDb(object, (sql) => {
      putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID, needsPasskey: true }));
      putWire(sql, wire("w-team", { needsPasskey: true }));
    });
    expect(await needsPasskey()).toBe(true);
    const once = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect((await op(object, "ana", "ask.answer", once)).body.error?.code).toBe("passkey");
    const viaPasskey = await op(object, "ana", "ask.answer", once, { passkeyRoute: true, passkeyApp: true });
    expect(viaPasskey.body.ok).toBe(true);
  });

  it("keeps pending Asks readable when their target card was deleted", async () => {
    const object = await seed();
    const deleteAsk = await op(object, "agent", "card.delete", { cardId: "app" });
    const editAsk = await op(object, "agent", "card.set_data", { cardId: "app", notes: "stale" });
    const editAskId = String(editAsk.body.askId);
    expect(
      (
        await op(object, "ana", "ask.answer", {
          askId: String(deleteAsk.body.askId),
          answer: "approve",
          duration: "once",
          targetScope: "card",
          opScope: "op",
        })
      ).body.ok,
    ).toBe(true);
    const pendingRes = await request(object, "ana", "/api/asks/pending");
    expect(pendingRes.status).toBe(200);
    const { asks: pending } = (await pendingRes.json()) as { asks: AskView[] };
    const stale = pending.find((entry) => entry.id === editAskId);
    expect(stale?.needsPasskey).toBe(false);
    expect(stale?.cardName).toBe("app.txt");
    const singleRes = await request(object, "ana", `/api/asks/${editAskId}`);
    expect(singleRes.status).toBe(200);
    expect(((await singleRes.json()) as AskView).needsPasskey).toBe(false);
  });
});

describe("parity routes", () => {
  const getJson = async <T>(object: string, who: Who, path: string) => {
    const response = await request(object, who, path);
    return { status: response.status, body: (await response.json()) as T };
  };
  const send = async (object: string, who: Who, method: string, path: string, body?: unknown) => {
    const response = await request(object, who, path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as OpAnswer };
  };
  const job = (id: string, cardId: string, state: Job["state"], createdAt = Date.now()): Job => ({
    id,
    placeId: null,
    cardId,
    kind: "deploy",
    caller: "ana",
    state,
    progress: null,
    summary: null,
    createdAt,
  });

  it("GET /api/changes: the newest first, by card, for owners of admin only", async () => {
    const object = await seed();
    await op(object, "ana", "card.set_data", { cardId: "app", notes: "x" });
    await op(object, "ana", "card.set_data", { cardId: "worker", notes: "x" });
    const all = await getJson<{
      changes: { id: string; summary: string; memberName: string }[];
      next: string | null;
    }>(object, "ana", "/api/changes");
    expect(all.body.changes.map((change) => change.summary)).toEqual([
      "card.set_data worker notes",
      "card.set_data app notes",
    ]);
    expect(all.body.changes[0]?.memberName).toBe("ana");
    const byCard = await getJson<{ changes: { summary: string }[] }>(
      object,
      "ana",
      "/api/changes?cardId=app",
    );
    expect(byCard.body.changes.map((change) => change.summary)).toEqual(["card.set_data app notes"]);
    const page = await getJson<{ changes: { id: string }[]; next: string | null }>(
      object,
      "ana",
      "/api/changes?limit=1",
    );
    expect(page.body.next).toBe(all.body.changes[0]?.id);
    const before = await getJson<{ changes: { summary: string }[] }>(
      object,
      "ana",
      `/api/changes?before=${page.body.next}`,
    );
    expect(before.body.changes.map((change) => change.summary)).toEqual(["card.set_data app notes"]);
    expect((await request(object, "ana", "/api/changes?limit=0")).status).toBe(400);
    expect((await request(object, "bob", "/api/changes")).status).toBe(403);
  });

  it("GET /api/jobs: only jobs on cards that the viewer reaches", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putJob(sql, job("j-app", "app", "succeeded"));
      putJob(sql, job("j-site", "site", "failed"));
    });
    const ids = async (who: Who) =>
      (await getJson<{ jobs: { id: string }[] }>(object, who, "/api/jobs")).body.jobs
        .map((each) => each.id)
        .sort();
    expect(await ids("ana")).toEqual(["j-app", "j-site"]);
    expect(await ids("bob")).toEqual(["j-site"]);
    expect(await ids("stranger")).toEqual([]);
  });

  type HistoryAnswer = {
    items: {
      key: string;
      kind: string;
      state?: string;
      canceled?: boolean;
      undoable?: boolean;
      linkedAsk?: { askId: string; duration: string } | null;
    }[];
    next: string | null;
    includeChanges: boolean;
    counts: { running: number; failed: number } | null;
  };
  const historyOf = async (object: string, who: Who, query = "") =>
    (await getJson<HistoryAnswer>(object, who, `/api/history${query}`)).body;
  const keysOf = async (object: string, who: Who, query = "") =>
    (await historyOf(object, who, query)).items.map((item) => item.key);

  /** Two changes, an Ask and two jobs, at fixed times: a job and a change share 3000, another pair 1000. */
  async function seedHistory() {
    const object = await seed();
    const first = await op(object, "ana", "card.set_data", { cardId: "app", notes: "x" });
    const second = await op(object, "ana", "card.set_data", { cardId: "worker", notes: "x" });
    const asked = await op(object, "agent", "card.set_data", { cardId: "app", notes: "y" });
    const [c1, c2, askId] = [first.body.data?.changeId, second.body.data?.changeId, asked.body.askId];
    await inDb(object, (sql) => {
      putJob(sql, job("j-app", "app", "succeeded", 3000));
      putJob(sql, job("j-site", "site", "failed", 1000));
      sql.exec("UPDATE changes SET at = 1000 WHERE id = ?", Number(c1));
      sql.exec("UPDATE changes SET at = 3000 WHERE id = ?", Number(c2));
      sql.exec("UPDATE asks SET created_at = 2000 WHERE id = ?", askId);
    });
    return { object, c1: String(c1), c2: String(c2), askId: String(askId) };
  }

  it("GET /api/history: merges changes, jobs and Asks newest first, and pages with no gap", async () => {
    const { object, c1, c2, askId } = await seedHistory();
    const all = ["job:j-app", `change:${c2}`, `ask:${askId}`, "job:j-site", `change:${c1}`];
    const full = await historyOf(object, "ana");
    expect(full.items.map((item) => item.key)).toEqual(all);
    expect([full.next, full.includeChanges, full.counts]).toEqual([null, true, { running: 1, failed: 1 }]);
    const walked: string[] = [];
    let before: string | null = null;
    do {
      const query: string = `?limit=2${before === null ? "" : `&before=${encodeURIComponent(before)}`}`;
      const page = await historyOf(object, "ana", query);
      walked.push(...page.items.map((item) => item.key));
      before = page.next;
    } while (before !== null);
    expect(walked).toEqual(all);
    for (const query of ["?limit=0", "?category=nope", "?status=nope", "?before=x", `?q=${"a".repeat(121)}`])
      expect((await request(object, "ana", `/api/history${query}`)).status, query).toBe(400);
  });

  it("GET /api/history: empty filtered feeds avoid per-entry reads", async () => {
    const object = await seed();
    const pending = await op(object, "agent", "room.create", { name: "waiting", parentRoomId: "team" });
    expect(pending.body.askId).toBeTypeOf("string");
    await inDb(object, async (sql) => {
      const size = 200;
      for (let i = 0; i < size; i++) {
        putJob(sql, { ...job(String(i), "app", "succeeded", i), kind: "exec.run" });
        sql.exec(
          "INSERT INTO changes (at, member, summary, patch) VALUES (?, 'ana', 'card.move app', '[]')",
          i,
        );
      }
      const graph = loadGraph(sql);
      for (const query of ["status=failed", "category=deploys"]) {
        const { sql: tracked, cost } = trackSql(sql);
        const response = history(new Request(`https://kit.example.com/api/history?${query}&counts=false`), {
          sql: tracked,
          graph,
          viewer: "ana" as MemberId,
          now: Date.now(),
          hidden: hiddenFrom(graph, undefined, 0),
          includeChanges: true,
          readsMap: true,
          reach: [],
        });
        expect(await response.json(), query).toEqual({
          items: [],
          next: null,
          includeChanges: true,
          counts: null,
        });
        // Allow one scan each of Jobs and changes plus fixed SQLite overhead.
        const { rowsRead, statements } = cost();
        expect(rowsRead, query).toBeLessThan(query === "status=failed" ? 20 : size * 3);
        expect(statements, query).toBeLessThan(10);
      }
    });
  });

  it("GET /api/history: counts are optional on the first page only", async () => {
    const { object } = await seedHistory();
    expect(historySearch({ counts: false })).toBe("?counts=false");
    expect(historySearch({ counts: true })).toBe("");
    const first = await historyOf(object, "ana", "?limit=1");
    expect(await historyOf(object, "ana", "?limit=1&counts=false")).toEqual({ ...first, counts: null });
    expect(await historyOf(object, "ana", "?limit=1&counts=true")).toEqual(first);
    const later = await historyOf(
      object,
      "ana",
      `?counts=true&before=${encodeURIComponent(String(first.next))}`,
    );
    expect(later.counts).toBeNull();
    expect((await request(object, "ana", "/api/history?counts=nope")).status).toBe(400);
  });

  it("GET /api/history: SQL filters agree with the visible feed across categories and statuses", async () => {
    const { object, c1, c2, askId } = await seedHistory();
    await inDb(object, (sql) => {
      putJob(sql, { ...job("j-lost", "site", "lost", 3000), kind: "exec.run" });
      putJob(sql, { ...job("j-active", "app", "queued", 3000), kind: "restart" });
      sql.exec("UPDATE changes SET summary = 'release.deploy' WHERE id = ?", Number(c1));
      sql.exec("UPDATE changes SET summary = 'release.deploy worker' WHERE id = ?", Number(c2));
      sql.exec(
        "INSERT INTO changes (at, member, summary, patch) VALUES (3000, 'ana', 'release.deploy_old', '[]')",
      );
      sql.exec(
        "UPDATE asks SET created_at = 3000, spec = json_set(spec, '$.op', 'deploy.start') WHERE id = ?",
        askId,
      );
    });
    const { items, counts } = (await getJson<HistoryResponse>(object, "ana", "/api/history")).body;
    expect(counts).toEqual({ running: 2, failed: 2 });
    for (const category of HISTORY_CATEGORIES) {
      for (const status of HISTORY_STATUSES) {
        const query = historySearch({ category, status, counts: false });
        const expected = items.filter((item) => inCategory(item, category) && hasStatus(item, status));
        expect(await keysOf(object, "ana", query), query).toEqual(expected.map((item) => item.key));
      }
    }
    const query = "?category=deploys&limit=1&counts=false";
    const walked: string[] = [];
    let before = "";
    for (let i = 0; i <= items.length; i++) {
      const page = await historyOf(object, "ana", query + before);
      walked.push(...page.items.map((item) => item.key));
      if (page.next === null) break;
      before = `&before=${encodeURIComponent(page.next)}`;
    }
    expect(walked).toEqual([
      "job:j-app",
      "job:j-active",
      `ask:${askId}`,
      `change:${c2}`,
      "job:j-site",
      `change:${c1}`,
    ]);
    expect(await keysOf(object, "bob", "?category=deploys&counts=false")).toEqual(["job:j-site"]);
    expect(await keysOf(object, "bob", "?status=failed&counts=false")).toEqual(["job:j-lost", "job:j-site"]);
  });

  it("GET /api/history: Undo checks later IDs even across filtered rows and out-of-order times", async () => {
    const { object, c1, c2 } = await seedHistory();
    await op(object, "ana", "card.set_data", { cardId: "app", notes: "new" });
    await inDb(object, (sql) => {
      sql.exec("UPDATE changes SET at = 4000, summary = 'release.deploy app' WHERE id = ?", Number(c1));
      sql.exec("UPDATE changes SET summary = 'release.deploy worker' WHERE id = ?", Number(c2));
    });
    const page = await historyOf(object, "ana", "?category=deploys&counts=false");
    expect(
      page.items.filter((item) => item.kind === "change").map((item) => [item.key, item.undoable]),
    ).toEqual([
      [`change:${c1}`, false],
      [`change:${c2}`, true],
    ]);
  });

  it("GET /api/history: filters by card, Room, actor, category, status and search", async () => {
    const { object, c1, c2, askId } = await seedHistory();
    expect(await keysOf(object, "ana", "?cardId=app")).toEqual(["job:j-app", `ask:${askId}`, `change:${c1}`]);
    expect(await keysOf(object, "ana", "?roomId=lab")).toEqual(["job:j-site"]);
    expect(await keysOf(object, "ana", "?actor=agent")).toEqual([`ask:${askId}`]);
    expect(await keysOf(object, "ana", "?category=failures")).toEqual(["job:j-site"]);
    expect(await keysOf(object, "ana", "?category=map")).toEqual([`change:${c2}`, `change:${c1}`]);
    expect(await keysOf(object, "ana", "?category=deploys")).toEqual(["job:j-app", "job:j-site"]);
    expect(await keysOf(object, "ana", "?status=running")).toEqual([`ask:${askId}`]);
    expect(await keysOf(object, "ana", "?status=undoable")).toEqual([`change:${c2}`, `change:${c1}`]);
    // The search matches the name of the card too, case-insensitive.
    expect(await keysOf(object, "ana", "?q=WORKER")).toEqual([`change:${c2}`]);
    // The counts keep the scope and ignore the category.
    expect((await historyOf(object, "ana", "?roomId=lab&category=map")).counts).toEqual({
      running: 0,
      failed: 1,
    });
  });

  it("GET /api/history: a viewer without change.read sees reachable jobs and own Asks, never changes", async () => {
    const { object, c1, askId } = await seedHistory();
    const bob = await historyOf(object, "bob");
    expect([bob.includeChanges, bob.items.map((item) => item.key)]).toEqual([false, ["job:j-site"]]);
    expect(await keysOf(object, "bob", "?status=undoable")).toEqual([]);
    expect(await keysOf(object, "agent")).toContain(`ask:${askId}`);
    expect((await keysOf(object, "agent")).some((key) => key.startsWith("change:"))).toBe(false);
    expect(await keysOf(object, "stranger")).toEqual([]);
    expect((await request(object, "bob", `/api/changes/${c1}`)).status).toBe(403);
  });

  it("GET /api/history: shows a timed approval once, as its change, and other answers as Asks", async () => {
    const object = await seed();
    const ask = async (name: string) =>
      String((await op(object, "agent", "room.create", { name, parentRoomId: "team" })).body.askId);
    const timed = await ask("a");
    const once = await ask("b");
    const denied = await ask("c");
    const canceled = await ask("d");
    const expired = await ask("e");
    const approve = { answer: "approve", targetScope: "card", opScope: "op" };
    await op(object, "ana", "ask.answer", { ...approve, askId: once, duration: "once" });
    await op(object, "ana", "ask.answer", { ...approve, askId: timed, duration: "1h" });
    await op(object, "ana", "ask.answer", { askId: denied, answer: "deny" });
    await op(object, "agent", "ask.cancel", { askId: canceled });
    await inDb(object, (sql) => sql.exec("UPDATE asks SET expires_at = 1 WHERE id = ?", expired));
    const items = (await historyOf(object, "ana")).items;
    expect(items.some((item) => item.key === `ask:${timed}`)).toBe(false);
    expect(items.find((item) => item.linkedAsk?.askId === timed)?.linkedAsk?.duration).toBe("1h");
    const entry = (id: string) => items.find((item) => item.key === `ask:${id}`);
    expect(entry(once)?.state).toBe("approved");
    expect([entry(denied)?.state, entry(denied)?.canceled]).toEqual(["denied", false]);
    expect([entry(canceled)?.state, entry(canceled)?.canceled]).toEqual(["denied", true]);
    expect(entry(expired)?.state).toBe("expired");
    const failures = await historyOf(object, "ana", "?status=failed");
    expect(failures.counts).toEqual({ running: 0, failed: 2 });
    expect(failures.items.map((item) => item.key).sort()).toEqual([`ask:${denied}`, `ask:${expired}`].sort());
    expect(await keysOf(object, "ana", "?status=running")).toEqual([]);
    expect(await keysOf(object, "ana", "?category=executions")).not.toContain(`ask:${timed}`);
    // The caller reads no changes, so it sees its timed approval as an Ask.
    const mine = (await historyOf(object, "agent")).items;
    expect(mine.find((item) => item.key === `ask:${timed}`)?.state).toBe("approved");
  });

  it("GET /api/changes/<id>: the rows before and after a change, and why it cannot be undone", async () => {
    const object = await seed();
    const set = async (note: string) =>
      String((await op(object, "ana", "card.set_data", { cardId: "app", notes: note })).body.data?.changeId);
    const first = await set("x");
    const second = await set("y");
    type Detail = {
      undoable: boolean;
      undoBlockedReason: string | null;
      isLatestForRows: boolean;
      entries: {
        table: string;
        id: string;
        before: { notes: unknown } | null;
        after: { notes: unknown } | null;
      }[];
    };
    const detail = async (id: string) => (await getJson<Detail>(object, "ana", `/api/changes/${id}`)).body;
    const older = await detail(first);
    expect(older.entries).toEqual([
      {
        table: "cards",
        id: "app",
        before: expect.objectContaining({ name: "app.txt", notes: "" }),
        after: expect.objectContaining({ notes: "x" }),
      },
    ]);
    expect([older.undoable, older.isLatestForRows, older.undoBlockedReason]).toEqual([
      false,
      false,
      "A later change modified the same rows.",
    ]);
    const newer = await detail(second);
    expect(newer.entries[0]?.after?.notes).toBe("y");
    expect([newer.undoable, newer.isLatestForRows]).toEqual([true, true]);
    const undo = String((await op(object, "ana", "change.undo", { changeId: second })).body.data?.changeId);
    expect((await detail(second)).undoBlockedReason).toBe(`Already undone by change #${undo}.`);
    const items = (await historyOf(object, "ana")).items;
    expect(items.map((item) => [item.key, item.undoable])).toEqual([
      [`change:${undo}`, true],
      [`change:${second}`, false],
      [`change:${first}`, false],
    ]);
    expect((await request(object, "ana", "/api/changes/999")).status).toBe(404);
  });

  it("GET /api/changes/<id> offers no Undo that change.undo refuses", async () => {
    const object = await seed();
    type Detail = { undoable: boolean; undoBlockedReason: string | null };
    const detail = async (id: string) => (await getJson<Detail>(object, "ana", `/api/changes/${id}`)).body;
    const refusal = async (id: string) =>
      (await op(object, "ana", "change.undo", { changeId: id })).body.error?.message;

    // Undo of a card.create would delete a card that holds keys now.
    const created = await op(object, "ana", "card.create", {
      kind: "file",
      roomId: "team",
      placeId: null,
      body: { name: "keys.txt", hostname: null },
    });
    const cardId = String(created.body.data?.cardId);
    const createdId = String(created.body.data?.changeId);
    const set = await op(object, "ana", "secrets.set", { cardId, key: "K", value: "v", preview: false });
    expect(set.body.ok).toBe(true);
    // Actions spend the grant of their definer, so only actions.configure writes them back.
    const actions = await op(object, "ana", "actions.configure", {
      cardId: "vault",
      actions: { ping: { kind: "http", title: "Ping", level: "use", url: "https://api.upstream.dev/ping" } },
    });
    const actionsId = String(actions.body.data?.changeId);
    for (const [id, why] of [
      [createdId, "which holds keys"],
      [actionsId, "the actions capability, which only actions.* changes"],
    ] as const) {
      const shown = await detail(id);
      expect([shown.undoable, shown.undoBlockedReason], id).toEqual([false, expect.stringContaining(why)]);
      expect(await refusal(id), id).toContain(why);
    }
  });

  it("GET /api/history: a job on a hidden card names neither its card nor its Room to a viewer", async () => {
    const object = await seed();
    // bob reaches only `site` in `lab`; the job runs the hidden card `app` (Room `team`) on the place `site`.
    await inDb(object, (sql) => putJob(sql, { ...job("j-hidden", "app", "failed"), placeId: "site" }));
    const [entry] = (
      await getJson<{ items: { key: string; roomId: string | null }[] }>(object, "bob", "/api/history")
    ).body.items;
    expect(entry).toMatchObject({ key: "job:j-hidden", roomId: null });
    for (const query of ["?q=app.txt", "?q=team", "?roomId=team"])
      expect(await keysOf(object, "bob", query), query).toEqual([]);
    // The place is in reach, so its name matches; an admin also finds the machine by name.
    expect(await keysOf(object, "bob", "?q=site.txt")).toEqual(["job:j-hidden"]);
    expect(await keysOf(object, "ana", "?q=site.txt")).toEqual(["job:j-hidden"]);
  });

  it("GET /api/history: the search matches the words that the panel shows", async () => {
    const { object, askId } = await seedHistory();
    const granted = await op(object, "ana", "wire.set", share("app"));
    const grant = `change:${String(granted.body.data?.changeId)}`;
    expect(await keysOf(object, "ana", "?q=granted")).toEqual([grant]);
    expect(await keysOf(object, "ana", "?q=Everyone")).toEqual([grant]);
    expect(await keysOf(object, "ana", "?q=granted%20everyone%20view")).toEqual([grant]);
    expect(await keysOf(object, "ana", "?q=failed")).toEqual(["job:j-site"]);
    expect(await keysOf(object, "ana", "?q=pending")).toEqual([`ask:${askId}`]);
    // A later page leaves the counts to the first page.
    const first = await historyOf(object, "ana", "?limit=1");
    const second = await historyOf(
      object,
      "ana",
      `?limit=1&before=${encodeURIComponent(String(first.next))}`,
    );
    expect([first.counts === null, second.counts]).toEqual([false, null]);
    expect((await request(object, "ana", "/api/changes/%E0%A4%A")).status).toBe(400);
  });

  it("GET /api/notifications and POST /api/notifications/mute", async () => {
    const object = await seed();
    await inDb(object, (sql) => putJob(sql, job("j-site", "site", "failed")));
    await op(object, "agent", "card.set_data", { cardId: "app", notes: "x" });
    type Feed = { events: { kind: string; muted: boolean }[]; mutes: Record<string, unknown> };
    const feed = async () => (await getJson<Feed>(object, "ana", "/api/notifications")).body;
    // The newest first: the Ask came after the failed job.
    expect((await feed()).events.map((event) => [event.kind, event.muted])).toEqual([
      ["ask", false],
      ["job", false],
    ]);
    expect(
      (await send(object, "ana", "POST", "/api/notifications/mute", { kind: "ask", until: "forever" })).body,
    ).toEqual({
      ok: true,
      data: { mutes: { ask: "forever" } },
    });
    const muted = await feed();
    expect(muted.mutes).toEqual({ ask: "forever" });
    expect(muted.events.find((event) => event.kind === "ask")?.muted).toBe(true);
    expect(
      (await send(object, "ana", "POST", "/api/notifications/mute", { kind: "ask", until: 1 })).status,
    ).toBe(400);
    expect(
      (await send(object, "ana", "POST", "/api/notifications/mute", { kind: "nope", until: null })).status,
    ).toBe(400);
    await send(object, "ana", "POST", "/api/notifications/mute", { kind: "ask", until: null });
    expect((await feed()).mutes).toEqual({});
    // bob does not answer the Ask, but he reaches `site` in lab, where the job failed.
    expect(
      (await getJson<Feed>(object, "bob", "/api/notifications")).body.events.map((event) => event.kind),
    ).toEqual(["job"]);
  });

  it("GET /api/push keeps a VAPID key that the install already holds", async () => {
    const object = await seed();
    const jwk = await generateVapidJwk();
    await inDb(object, (sql) => putMeta(sql, VAPID_META_KEY, jwk));
    const { publicKey } = (await vapidKey(jwk)) ?? { publicKey: null };
    const read = await getJson<{ vapidPublicKey: string }>(object, "ana", "/api/push");
    expect(read.body.vapidPublicKey).toBe(publicKey);
    expect(await inDb(object, (sql) => getMeta(sql, VAPID_META_KEY))).toBe(jwk);
  });

  it("GET /api/push, POST /api/push/subscribe and DELETE /api/push/:id", async () => {
    const object = await seed();
    type Devices = { vapidPublicKey: string | null; devices: { id: string; endpoint: string }[] };
    const devices = async (who: Who = "ana") => (await getJson<Devices>(object, who, "/api/push")).body;
    // A fresh install has no VAPID key: the first read makes one, and later reads keep it.
    expect(await inDb(object, (sql) => getMeta(sql, VAPID_META_KEY))).toBeNull();
    const first = await devices();
    expect(first.devices).toEqual([]);
    // The uncompressed P-256 point (65 bytes) in base64url is 87 characters.
    expect(first.vapidPublicKey).toMatch(/^B[A-Za-z0-9_-]{86}$/);
    const storedJwk = await inDb(object, (sql) => getMeta(sql, VAPID_META_KEY));
    expect(await vapidKey(storedJwk ?? undefined)).toMatchObject({ publicKey: first.vapidPublicKey });
    expect((await devices()).vapidPublicKey).toBe(first.vapidPublicKey);
    expect(await inDb(object, (sql) => getMeta(sql, VAPID_META_KEY))).toBe(storedJwk);

    const subscription = {
      endpoint: "https://push.example.com/abc",
      keys: { p256dh: "p-key", auth: "a-key" },
    };
    const created = await send(object, "ana", "POST", "/api/push/subscribe", subscription);
    expect(created.status).toBe(201);
    const id = String(created.body.data?.id);
    await send(object, "ana", "POST", "/api/push/subscribe", { ...subscription, label: "Phone" });
    expect((await devices()).devices).toMatchObject([
      { id, endpoint: subscription.endpoint, label: "Phone" },
    ]);
    expect((await devices("bob")).devices).toEqual([]);
    expect(
      (await send(object, "ana", "POST", "/api/push/subscribe", { ...subscription, endpoint: "http://x" }))
        .status,
    ).toBe(400);
    expect((await send(object, "bob", "DELETE", `/api/push/${id}`)).status).toBe(404);
    expect((await send(object, "ana", "DELETE", `/api/push/${id}`)).body).toEqual({ ok: true, data: { id } });
    expect((await devices()).devices).toEqual([]);
  });

  it("POST /api/sessions/sign-out-all ends the sessions of every kitshn app (K-110)", async () => {
    const object = await seed();
    await op(object, "ana", "wire.set", { ...timedWire(Date.now() + HOUR), endsAt: null });
    await settled(object);
    await cfTake(object);
    expect((await send(object, "bob", "POST", "/api/sessions/sign-out-all")).status).toBe(403);
    const signedOut = await send(object, "ana", "POST", "/api/sessions/sign-out-all");
    expect(signedOut.body).toEqual({ ok: true, data: { revoked: ["app:app.example.com"], left: [] } });
    expect(await cfTake(object)).toEqual(["revoke"]);
    // The v2 apps that the importer adopted end too; their policies are no apps.
    await inDb(object, (sql) => {
      const adopted = (key: string, id: string) =>
        sql.exec(
          "INSERT INTO cf_objects (kind, key, desired, applied) VALUES ('cf-access', ?, NULL, ?)",
          key,
          JSON.stringify({ id, aud: `aud-${id}` }),
        );
      adopted("app:old:old.example.com", "cf-old");
      adopted("policy:old", "cf-policy");
      // Path-only public applications never have Access sessions.
      for (const key of [":public-op", ":mcp-oauth"])
        sql.exec(
          "INSERT OR REPLACE INTO cf_objects (kind, key, desired, applied) VALUES ('access_app', ?, NULL, ?)",
          key,
          JSON.stringify({ id: "cf-" + key, aud: "", body: { name: "kitshn " + key } }),
        );
    });
    const again = await send(object, "ana", "POST", "/api/sessions/sign-out-all");
    expect(again.body).toEqual({
      ok: true,
      data: { revoked: ["app:app.example.com", "app:old:old.example.com"], left: [] },
    });
    expect(await cfTake(object)).toEqual(["revoke", "revoke"]);
  });

  it("signs out everywhere only with the passkey that the owner's Wire asks", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID, needsPasskey: true })),
    );
    const signOut = async (who: Who, path: string, passkeyApp: boolean) => {
      const response = await request(object, who, path, { method: "POST" }, passkeyApp);
      return [response.status, ((await response.json()) as OpAnswer).error?.code];
    };
    const signedOutAt = () => inDb(object, (sql) => getMeta(sql, SIGNED_OUT_KEY));
    const passkeyPath = "/op/passkey/sessions/sign-out-all";
    expect(await signOut("ana", "/api/sessions/sign-out-all", false)).toEqual([403, "passkey"]);
    expect(await signOut("ana", passkeyPath, false)).toEqual([403, "passkey"]);
    expect(await signOut("bob", passkeyPath, true)).toEqual([403, "refused"]);
    expect(await signedOutAt()).toBeNull();
    expect(await signOut("ana", passkeyPath, true)).toEqual([200, undefined]);
    expect(await signedOutAt()).not.toBeNull();
  });

  it("needs a passkey for a join code when the admin Wire asks one", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID, needsPasskey: true })),
    );
    const minted = await send(object, "ana", "POST", "/api/machines/join-token", {});
    expect(minted.status).toBe(403);
    expect(minted.body.error?.code).toBe("passkey");

    // K-1723: the same route under /op/passkey/machines/ counts the passkey, only through the passkey app.
    const passkeyRoute = async (path: string, passkeyApp: boolean) => {
      const response = await request(object, "ana", path, { method: "POST", body: "{}" }, passkeyApp);
      return { status: response.status, body: (await response.json()) as OpAnswer };
    };
    const noApp = await passkeyRoute("/op/passkey/machines/join-token", false);
    expect([noApp.status, noApp.body.error?.code]).toEqual([403, "passkey"]);
    const passkeyMint = await passkeyRoute("/op/passkey/machines/join-token", true);
    expect(passkeyMint.status).toBe(201);
    expect(String(passkeyMint.body.data?.token)).toMatch(/^kjt_/);
  });

  it("GET /api/machines and POST /api/machines/join-token, for owners of admin only", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        legacyCard({
          id: "vps",
          kind: "place",
          placeId: null,
          roomId: "team",
          body: { name: "vps-1" },
        }),
      ),
    );
    const listed = await getJson<{ machines: unknown[] }>(object, "ana", "/api/machines");
    expect(listed.body.machines).toEqual([
      {
        id: "vps",
        name: "vps-1",
        roomId: "team",
        online: false,
        version: null,
        os: null,
        sets: [],
      },
    ]);
    expect((await request(object, "bob", "/api/machines")).status).toBe(403);

    expect((await send(object, "bob", "POST", "/api/machines/join-token", {})).status).toBe(403);
    const minted = await send(object, "ana", "POST", "/api/machines/join-token", { name: "laptop" });
    expect(minted.status).toBe(201);
    const token = String(minted.body.data?.token);
    expect(token).toMatch(/^kjt_[0-9a-f]{64}$/);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
    const hash = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    // Only the hash stays; the token itself is nowhere in the store.
    expect(await inDb(object, (sql) => getPluginKv(sql, "join", hash) !== null)).toBe(true);
    expect(await inDb(object, (sql) => getPluginKv(sql, "join", token))).toBeNull();

    await op(object, "ana", "pause.set", { paused: true });
    expect((await send(object, "ana", "POST", "/api/machines/join-token", {})).status).toBe(423);
  });

  it("POST /join/exchange trades a join code once for the secrets of a new machine (K-602)", async () => {
    const object = await seed();
    const minted = await send(object, "ana", "POST", "/api/machines/join-token", { name: "vps-1" });
    const code = String(minted.body.data?.token);
    // The service token is made with the code, so Access has it before the machine trades the code.
    expect(await account(object, (fake) => fake.calls)).toEqual([
      "POST /accounts/acct/access/service_tokens",
    ]);
    const { x: publicKey } = await newMachineKey();
    const exchange = (key: unknown = publicKey, sent = code) =>
      publicJoin(object, "/join/exchange", { code: sent, publicKey: key });

    expect((await exchange("short")).status).toBe(400);
    expect((await publicJoin(object, "/join/exchange", null, "GET")).status).toBe(405);

    // A refusal of Cloudflare undoes what the trade made and keeps the code with its token.
    await account(object, (fake) => (fake.fail = "/cfd_tunnel"));
    const refused = await exchange();
    expect(refused.status).toBe(502);
    expect(await account(object, (fake) => fake.calls.filter((call) => call.startsWith("DELETE")))).toEqual(
      [],
    );
    await account(object, (fake) => (fake.fail = null));

    const joined = await exchange();
    expect(joined.status).toBe(200);
    const secrets = await openJoin(code, joined.body as { iv: string; sealed: string });
    expect(secrets).toMatchObject({
      server: "https://kit.example.com",
      clientId: "client-1.access",
      clientSecret: "secret-1",
      tunnelToken: "tunnel-token",
    });
    const placeId = secrets.machineId;
    // The place card takes the id that `machine.join` named.
    expect(placeId).toBe(minted.body.data?.placeId);
    expect(await inDb(object, (sql) => getCard(sql, placeId))).toMatchObject({
      name: "vps-1",
      roomId: "private",
      capabilities: {
        place: {
          config: {
            machine: {
              clientId: "client-1.access",
              serviceTokenId: "st-1",
              tunnelId: "tun-2",
              key: { kind: "public", publicKey, fingerprint: await fingerprintOf(publicKey) },
            },
          },
        },
      },
    });
    expect(await inDb(object, (sql) => findLeaf(loadGraph(sql), "place", placeId))).not.toBeNull();

    // A replay finds no code.
    expect((await exchange()).status).toBe(404);

    const late = String((await send(object, "ana", "POST", "/api/machines/join-token", {})).body.data?.token);
    await expireRecords(object, "join");
    const expired = await exchange(publicKey, late);
    expect(expired.status).toBe(410);
    expect(String(expired.body.error)).toContain("expired");
    // The token of the expired code goes from Access with the next alarm.
    await until(async () =>
      (await account(object, (fake) => fake.calls)).includes(
        "DELETE /accounts/acct/access/service_tokens/st-3",
      ),
    );
  });

  it("deletes the service token of a join code that ends unused, and retries a refused delete", async () => {
    const object = await seed();
    const minted = await send(object, "ana", "POST", "/api/machines/join-token", {});
    expect(minted.status).toBe(201);
    const expiresAt = Number(minted.body.data?.expiresAt);
    // The alarm wakes when the code ends, at the latest.
    expect(await alarmAt(object)).toBeLessThanOrEqual(expiresAt);
    await expireRecords(object, "join");
    const clean = (now: number) =>
      runInDurableObject(stub(object), (instance, state) =>
        cleanJoins(state.storage.sql, { accountId: "acct", call: instance.account.call }, now),
      );
    const orphans = () =>
      inDb(object, (sql) => [
        ...sql.exec<{ scope_key: string }>(
          "SELECT scope_key FROM plugin_kv WHERE plugin_kind = ?",
          "join-orphan",
        ),
      ]);
    await account(object, (fake) => (fake.fail = "/service_tokens/st-1"));
    const now = Date.now();
    await clean(now);
    expect(
      await inDb(object, (sql) => [...sql.exec("SELECT 1 FROM plugin_kv WHERE plugin_kind = 'join'")]),
    ).toEqual([]);
    expect((await orphans()).map((row) => row.scope_key)).toEqual(["st-1"]);
    // A refused delete waits before it tries again.
    await clean(now + 1);
    expect(
      (await account(object, (fake) => fake.calls)).filter((call) => call.startsWith("DELETE")),
    ).toHaveLength(1);
    await account(object, (fake) => (fake.fail = null));
    await clean(now + 120_000);
    expect(await orphans()).toEqual([]);
    expect((await account(object, (fake) => fake.calls)).filter((call) => call.startsWith("DELETE"))).toEqual(
      [
        "DELETE /accounts/acct/access/service_tokens/st-1",
        "DELETE /accounts/acct/access/service_tokens/st-1",
      ],
    );
  });

  it("trades a code that has no pre-made token or place id, as a code from before them", async () => {
    const object = await seed();
    // Cloudflare refuses the token at mint: the code still works and the trade makes the token.
    await account(object, (fake) => (fake.fail = "/access/service_tokens"));
    const code = String((await send(object, "ana", "POST", "/api/machines/join-token", {})).body.data?.token);
    await account(object, (fake) => (fake.fail = null));
    // An older record: drop the place id too.
    await inDb(object, (sql) => {
      for (const row of sql.exec<{ scope_key: string; blob: ArrayBuffer }>(
        "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = 'join'",
      )) {
        const { placeId: _, ...record } = JSON.parse(new TextDecoder().decode(row.blob)) as Record<
          string,
          unknown
        >;
        expect(record["token"]).toBeUndefined();
        putPluginKv(
          sql,
          "join",
          row.scope_key,
          new TextEncoder().encode(JSON.stringify(record)).buffer as ArrayBuffer,
        );
      }
    });
    const { x: publicKey } = await newMachineKey();
    const joined = await publicJoin(object, "/join/exchange", { code, publicKey });
    expect(joined.status).toBe(200);
    const secrets = await openJoin(code, joined.body as { iv: string; sealed: string });
    expect(secrets).toMatchObject({ clientId: "client-1.access", clientSecret: "secret-1" });
    expect(await inDb(object, (sql) => getCard(sql, secrets.machineId))).toMatchObject({
      capabilities: { place: {} },
    });
  });

  it("takes an address over once, from the Worker that the owner approved", async () => {
    const object = await seed();
    const host = "app.example.com";
    /** The Worker that has the address in Cloudflare, and what the reconciler asked before each try. */
    const world = { holder: "docs-old" as string | null, status: 409, slow: false, tries: [] as string[] };
    await runInDurableObject(stub(object), (kernel) => {
      const put = kernel.cf.put.bind(kernel.cf);
      kernel.cf.put = async (body, id, login?: unknown, recovery?: Parameters<CfApiClient["put"]>[3]) => {
        if (body.kind !== "dns" || body.key !== host || world.holder === null) return put(body, id);
        const worker = world.holder;
        const { takeovers } = recovery!;
        // The approval ran out while Cloudflare looked for the Worker.
        const clock = world.slow && vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * 60_000);
        const approved = takeovers.approved(host, worker);
        if (clock) clock.mockRestore();
        world.tries.push(`${worker} ${approved}`);
        // As the client does it before it detaches the address. A 500 stands for a failed look at the Worker.
        if (approved && world.status !== 500) {
          takeovers.spend(host);
          expect(takeovers.approved(host, worker)).toBe(false);
        }
        if (approved && world.status === 409) {
          world.holder = null;
          return put(body, id);
        }
        const status = approved ? world.status : 409;
        throw new CfApiError(status, `Worker ${worker} holds ${host}.`, "normal", {
          worker,
          takeover: false,
          offer: true,
        });
      };
    });
    /** Waits for the end of the run that made try number `count`. */
    const tried = async (count: number) => {
      await until(async () => world.tries.length === count);
      await stub(object).backgroundDone();
    };
    await op(object, "ana", "wire.set", share("app"));
    await tried(1);
    const seen = async () => {
      const read = (await (await request(object, "ana", "/api/diagnostics")).json()) as Extract<
        Diagnostics,
        { scope: "system" }
      >;
      const row = read.cloudflare.problems.find(({ kind, key }) => kind === "dns" && key === host);
      return row && [row.holder, row.takeover];
    };
    const take = async (who: Who, body: unknown, address = host) => {
      const answer = await send(object, who, "POST", `/api/addresses/${address}/take-over`, body);
      await stub(object).backgroundDone();
      return [answer.status, answer.body.error?.code];
    };
    expect(await seen()).toEqual(["docs-old", "offer"]);
    expect(world.tries).toEqual(["docs-old false"]);

    expect(await take("bob", { worker: "docs-old" })).toEqual([403, "refused"]);
    expect(await take("ana", {})).toEqual([400, "invalid"]);
    expect(await take("ana", { worker: "docs-old" }, "other.example.com")).toEqual([404, "not-found"]);
    // Another Worker got the address after the owner looked.
    expect(await take("ana", { worker: "docs-older" })).toEqual([409, "invalid"]);
    expect(world.tries).toHaveLength(1);

    // Cloudflare refuses: the approval ends with this try, and the owner can decide again.
    world.status = 403;
    expect(await take("ana", { worker: "docs-old" })).toEqual([202, undefined]);
    await tried(2);
    expect(world.tries.at(-1)).toBe("docs-old true");
    expect(await seen()).toEqual(["docs-old", "offer"]);

    // No clear answer: the approval waits for the next try. It names one Worker, so another one keeps the address.
    world.status = 500;
    await take("ana", { worker: "docs-old" });
    await tried(3);
    expect(await seen()).toEqual(["docs-old", "approved"]);
    world.holder = "docs-new";
    await inDb(object, (sql) => sql.exec("UPDATE cf_objects SET retry_at = 1 WHERE kind = 'dns'"));
    await runInDurableObject(stub(object), (kernel) => kernel.alarm());
    await tried(4);
    expect(world.tries.at(-1)).toBe("docs-new false");
    expect(await seen()).toEqual(["docs-new", "offer"]);

    await op(object, "ana", "pause.set", { paused: true });
    expect(await take("ana", { worker: "docs-new" })).toEqual([423, "paused"]);
    await op(object, "ana", "pause.set", { paused: false });
    world.status = 409;
    world.slow = true;
    expect(await take("ana", { worker: "docs-new" })).toEqual([202, undefined]);
    await tried(5);
    expect(world.tries.at(-1)).toBe("docs-new false");
    expect(await seen()).toEqual(["docs-new", "offer"]);

    world.slow = false;
    expect(await take("ana", { worker: "docs-new" })).toEqual([202, undefined]);
    await tried(6);
    expect(world.tries.at(-1)).toBe("docs-new true");
    expect(await seen()).toBeUndefined();
    expect(await inDb(object, (sql) => getCfObject(sql, "dns", host))).toMatchObject({ error: null });
    expect(
      await inDb(object, (sql) =>
        sql.exec("SELECT scope_key FROM plugin_kv WHERE plugin_kind = 'address-takeover'").toArray(),
      ),
    ).toEqual([]);
  });

  it("GET /api/library lists the files and sites that the viewer reaches", async () => {
    const object = await seed();
    type Library = { items: { id: string; url: string | null; name: string }[] };
    const ana = (await getJson<Library>(object, "ana", "/api/library")).body.items;
    expect(
      ana
        .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((item) => [item.id, item.url, item.name]),
    ).toEqual([
      ["app", "https://app.example.com", "app.txt"],
      ["site", null, "site.txt"],
    ]);
    expect((await getJson<Library>(object, "bob", "/api/library")).body.items.map((item) => item.id)).toEqual(
      ["site"],
    );
    expect((await request(object, "ana", "/api/library/nope")).status).toBe(404);
  });
});

describe("card icons", () => {
  it("saves a capability key only while its card supplies the icon", async () => {
    const object = await seed();
    const choose = () => op(object, "ana", "card.set_data", { cardId: "app", icon: "cap:external:journal" });
    expect((await choose()).status).toBe(400);
    await inDb(object, (sql) => {
      const card = getCard(sql, "app")!;
      putCard(sql, {
        ...card,
        capabilities: {
          ...card.capabilities,
          "external:journal": { version: 1, grantedBy: null, config: { icon: "📔" } },
        },
      });
    });
    expect((await choose()).status).toBe(200);
    expect(await inDb(object, (sql) => getCard(sql, "app")?.icon)).toBe("cap:external:journal");
  });
  const png = {
    cardId: "vault",
    contentType: "image/png",
    base64:
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==",
  };
  const webp = {
    ...png,
    contentType: "image/webp",
    base64: "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=",
  };
  const path = (icon: string) => "/api/cards/vault/icon?v=" + encodeURIComponent(icon);

  it("checks WebP image chunks inside extended containers and animation frames", async () => {
    const object = await seed();
    const chunk = (tag: string, data: string) =>
      tag + String.fromCharCode(data.length, 0, 0, 0) + data + (data.length % 2 ? "\0" : "");
    const stage = async (chunks: string, flags = 0) => {
      const header = chunk("VP8X", String.fromCharCode(flags) + "\0".repeat(9));
      const base64 = btoa(chunk("RIFF", "WEBP" + header + chunks));
      return (await op(object, "ana", "card.stage_icon", { ...webp, base64 })).body;
    };
    const image = atob(webp.base64).slice(12);
    const frame = (data: string) => chunk("ANIM", "\0".repeat(6)) + chunk("ANMF", "\0".repeat(16) + data);
    expect((await stage(chunk("JUNK", "a") + image)).ok).toBe(true);
    expect((await stage(frame(image), 2)).ok).toBe(true);
    for (const data of [chunk("EXIF", image), image.slice(0, -2), image + "VP8 ", chunk("VP8L", "abcdef")]) {
      expect((await stage(data)).error?.code).toBe("invalid");
    }
    expect((await stage(frame(chunk("EXIF", image)), 2)).error?.code).toBe("invalid");
  });

  it("shows only the selected version of a visible card without a URL and restores it through Undo", async () => {
    const object = await seed();
    const stage = async (input: typeof png) => {
      const { body } = await op(object, "ana", "card.stage_icon", input);
      expect(body).toEqual({ ok: true, data: { icon: expect.stringMatching(/^image:/) } });
      return String(body.data?.icon);
    };
    const set = (icon: string | null, cardId = "vault") =>
      op(object, "ana", "card.set_data", { cardId, icon });
    await stage({ ...webp, base64: "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==" });
    const first = await stage(png);
    expect((await request(object, "ana", path(first))).status).toBe(404);
    expect((await set(first, "app")).body.error?.code).toBe("invalid");
    expect((await set(first)).body.ok).toBe(true);
    const second = await stage(webp);
    expect((await request(object, "ana", path(second))).status).toBe(404);
    expect((await request(object, "ana", "/api/cards/vault/icon")).status).toBe(404);
    expect((await request(object, "stranger", path(first))).status).toBe(404);
    const image = await request(object, "agent", path(first));
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("cache-control")).toBe("private, no-store");
    expect(image.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(
      Uint8Array.from(atob(png.base64), (c) => c.charCodeAt(0)),
    );
    const changed = await set(second);
    expect((await request(object, "ana", path(first))).status).toBe(404);
    expect((await request(object, "ana", path(second))).headers.get("content-type")).toBe("image/webp");
    const undo = async (change: OpAnswer) =>
      expect((await op(object, "ana", "change.undo", { changeId: change.data?.changeId })).body.ok).toBe(
        true,
      );
    await undo(changed.body);
    expect((await request(object, "ana", path(first))).status).toBe(200);
    const deleted = await op(object, "ana", "card.delete", { cardId: "vault" });
    expect((await request(object, "ana", path(first))).status).toBe(404);
    await undo(deleted.body);
    expect((await request(object, "ana", path(first))).status).toBe(200);
    for (const icon of ["builtin", "favicon", "symbol:bolt:yellow", "emoji:👨‍👩‍👧", null]) {
      expect((await set(icon)).body.ok).toBe(true);
      expect(await inDb(object, (sql) => getCard(sql, "vault")?.icon)).toBe(icon);
      expect((await request(object, "ana", path(first))).status).toBe(404);
    }
  });

  it("reclaims abandoned drafts at capacity and keeps current and historical images", async () => {
    const object = await seed();
    const stage = () => op(object, "ana", "card.stage_icon", png);
    const select = (icon: unknown) => op(object, "ana", "card.set_data", { cardId: "vault", icon });
    const first = (await stage()).body.data?.icon;
    expect((await select(first)).body.ok).toBe(true);
    const current = (await stage()).body.data?.icon;
    const change = await select(current);
    expect(change.body.ok).toBe(true);
    await inDb(object, (sql) =>
      sql.exec(
        `WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<62)
      INSERT INTO card_icons SELECT 'image:draft-'||x, card_id, staged_at, content_type, bytes
        FROM seq, (SELECT * FROM card_icons LIMIT 1)`,
      ),
    );
    expect((await stage()).body.error?.message).toContain("storage is full");
    await inDb(object, (sql) => sql.exec("UPDATE card_icons SET staged_at=1"));
    expect((await stage()).body.ok).toBe(true);
    expect(await inDb(object, (sql) => sql.exec("SELECT count(*) AS n FROM card_icons").one().n)).toBe(3);
    expect((await request(object, "ana", path(String(current)))).status).toBe(200);
    expect((await op(object, "ana", "change.undo", { changeId: change.body.data?.changeId })).body.ok).toBe(
      true,
    );
    expect((await request(object, "ana", path(String(first)))).status).toBe(200);
  });

  it("checks the bytes before asking and binds a single approval and receipt to the exact upload", async () => {
    const object = await seed();
    const stage = (input: typeof png) => op(object, "agent", "card.stage_icon", input);
    for (const input of [
      { ...png, base64: "not base64" },
      { ...png, base64: btoa("<svg/>") },
      { ...png, base64: png.base64.slice(0, 16) },
      { ...png, contentType: "image/jpeg" },
      { ...png, contentType: "image/svg+xml" },
      { ...png, base64: btoa("x".repeat(102401)) },
    ])
      expect((await stage(input)).body.error?.code).toBe("invalid");
    expect((await op(object, "bob", "card.stage_icon", png)).status).toBe(403);
    const askId = (await stage(png)).body.askId;
    expect(askId).toBeTruthy();
    expect(await inDb(object, (sql) => sql.exec("SELECT id FROM card_icons").toArray())).toEqual([]);
    const approve = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
    expect((await op(object, "ana", "ask.answer", approve)).body.ok).toBe(true);
    const blue = {
      ...png,
      base64:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEUAAP+KeNJXAAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==",
    };
    expect((await stage(blue)).status).toBe(202);
    const retry = async () =>
      (
        await request(object, "agent", "/op/card.stage_icon", {
          method: "POST",
          headers: { "x-kitshn-request-id": "retry-icon" },
          body: JSON.stringify(png),
        })
      ).json() as Promise<OpAnswer>;
    const staged = await retry();
    expect(staged.ok).toBe(true);
    expect(await retry()).toEqual(staged);
    expect((await stage(png)).status).toBe(202);
    const icon = staged.data?.icon;
    expect((await op(object, "agent", "card.set_data", { cardId: "vault", icon })).status).toBe(202);
    expect((await op(object, "ana", "card.set_data", { cardId: "vault", icon })).status).toBe(200);
    const reset = await op(object, "agent", "card.set_data", { cardId: "vault", icon: null });
    expect(await (await request(object, "ana", "/api/asks/" + reset.body.askId)).text()).toContain(
      "icon Automatic",
    );
    const rows = await inDb(object, (sql) =>
      ["asks", "changes", "command_receipts"].flatMap((table) =>
        sql.exec("SELECT * FROM " + table).toArray(),
      ),
    );
    expect(JSON.stringify(rows)).not.toContain(png.base64);
    const graph = await (await request(object, "ana", "/api/state")).text();
    expect(graph).toContain(icon);
    expect(graph).not.toContain(png.base64);
  });
});

describe("site metadata (GET /api/cards/<cardId>/meta and /favicon)", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const SVG = new TextEncoder().encode(
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  );
  const html =
    (head: string, headers: Record<string, string> = {}) =>
    () =>
      new Response(`<!doctype html><html><head>${head}</head><body><title>Not this</title></body></html>`, {
        headers: { "content-type": "text/html; charset=utf-8", ...headers },
      });
  const image =
    (bytes: Uint8Array, contentType = "image/png") =>
    () =>
      new Response(bytes, { headers: { "content-type": contentType } });
  const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } });
  const web = <R>(object: string, body: (sites: FakeSites) => R) =>
    runInDurableObject(stub(object), (instance) => body(instance.sites));
  const meta = async (object: string, who: Who, cardId = "app", query = "") => {
    const response = await request(object, who, `/api/cards/${cardId}/meta${query}`);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const putFileCard = (object: string, id: string, body: { readonly [key: string]: string }) =>
    inDb(object, (sql) =>
      putCard(sql, legacyCard({ id, kind: "site.static", placeId: null, roomId: "team", body })),
    );

  it("reads the title, description, preview image and favicon, checks the frame, and caches the answer", async () => {
    const object = await seed();
    await web(object, (sites) => {
      sites.routes.set(
        "https://app.example.com/",
        html(
          `<title> App
            home </title><meta name="description" content="Plain description">
           <meta property="og:image" content="/preview.png"><link rel="apple-touch-icon" href="/touch.png">
           <link rel="icon" href="/icon.png">`,
          { "x-frame-options": "SAMEORIGIN" },
        ),
      );
      sites.routes.set("https://app.example.com/icon.png", image(PNG, "text/plain"));
    });
    const first = await meta(object, "ana");
    expect(first).toEqual({
      status: 200,
      body: {
        cardId: "app",
        url: "https://app.example.com/",
        title: "App home",
        description: "Plain description",
        ogImage: "https://app.example.com/preview.png",
        faviconUrl: "/api/cards/app/favicon",
        faviconSource: "site",
        frameable: false,
        frameReason: "It sends X-Frame-Options: SAMEORIGIN.",
        checkedAt: expect.any(Number),
      },
    });
    // The bytes name the type, not the server's content type.
    const icon = await request(object, "ana", "/api/cards/app/favicon");
    expect(icon.headers.get("content-type")).toBe("image/png");
    expect(icon.headers.get("x-content-type-options")).toBe("nosniff");
    expect(icon.headers.get("cache-control")).toBe("private, max-age=21600");
    expect(new Uint8Array(await icon.arrayBuffer())).toEqual(PNG);

    const calls = await web(object, (sites) => sites.calls.length);
    expect((await meta(object, "ana")).body).toEqual(first.body);
    expect(await web(object, (sites) => sites.calls.length)).toBe(calls);

    // A refresh skips the cache, for a member who controls the card only.
    expect((await meta(object, "ana", "app", "?refresh=1")).status).toBe(200);
    expect(await web(object, (sites) => sites.calls.length)).toBeGreaterThan(calls);
    await op(object, "ana", "wire.set", {
      wireId: null,
      targetKind: "card",
      targetId: "app",
      who: "bob",
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
    expect((await meta(object, "bob")).status).toBe(200);
    expect((await meta(object, "bob", "app", "?refresh=1")).status).toBe(403);
  });

  it("prefers og: tags, and reads CSP frame-ancestors over X-Frame-Options", async () => {
    const object = await seed();
    const page = (csp: string) =>
      html(
        '<title>T</title><meta property="og:title" content="OG title"><meta property="og:description" content="OG">',
        {
          "content-security-policy": csp,
          "x-frame-options": "DENY",
        },
      );
    const check = async (csp: string) => {
      await web(object, (sites) => sites.routes.set("https://app.example.com/", page(csp)));
      return (await meta(object, "ana", "app", "?refresh=1")).body;
    };
    expect(await check("default-src 'self'; frame-ancestors https://kit.example.com")).toMatchObject({
      title: "OG title",
      description: "OG",
      frameable: true,
      frameReason: null,
      faviconUrl: null,
    });
    expect((await check("frame-ancestors *.example.com")).frameable).toBe(true);
    expect(await check("frame-ancestors 'none'")).toMatchObject({
      frameable: false,
      frameReason: expect.stringContaining("frame-ancestors"),
    });
    expect((await check("frame-ancestors 'self'")).frameable).toBe(false);
  });

  it("fetches only the card's own address, never an IP literal, a private name or a downgrade", async () => {
    const object = await seed();
    for (const [id, address] of [
      ["ip", "https://127.0.0.1/"],
      ["ip6", "https://[::1]/"],
      ["decimal", "https://2130706433/"],
      ["local", "printer.local"],
      ["localhost", "localhost"],
      ["internal", "https://db.internal/"],
      ["port", "https://app.example.com:8080/"],
      ["ftp", "ftp://app.example.com/"],
    ] as const) {
      await putFileCard(object, id, { address });
      const answer = await meta(object, "ana", id);
      expect(answer.status, id).toBe(404);
    }
    // An explicit http address on a public name is fetched; a URL of the request never is.
    await putFileCard(object, "plain", { url: "http://plain.example.com" });
    await web(object, (sites) => sites.routes.set("http://plain.example.com/", html("<title>Plain</title>")));
    expect((await meta(object, "ana", "plain", "?url=https://evil.example.com/")).body).toMatchObject({
      title: "Plain",
      frameable: true,
    });
    expect(await web(object, (sites) => sites.calls)).not.toContain("https://evil.example.com/");

    // Each redirect target passes the same check; an https start never redirects to http.
    const redirected = async (location: string) => {
      await web(object, (sites) => sites.routes.set("https://app.example.com/", redirect(location)));
      return (await meta(object, "ana", "app", "?refresh=1")).body;
    };
    for (const location of ["http://app.example.com/", "https://10.0.0.1/", "https://localhost/admin"])
      expect(await redirected(location)).toMatchObject({ frameable: false, title: null, faviconUrl: null });
    expect(await redirected("https://team.cloudflareaccess.com/cdn-cgi/access/login")).toMatchObject({
      frameable: false,
      frameReason: expect.stringContaining("Cloudflare Access"),
    });
    await web(object, (sites) => {
      for (const n of [1, 2, 3, 4])
        sites.routes.set(
          `https://app.example.com/${n === 1 ? "" : n - 1}`,
          redirect(`https://app.example.com/${n}`),
        );
    });
    expect((await meta(object, "ana", "app", "?refresh=1")).body["frameReason"]).toContain("more than 3");
    await web(object, (sites) => sites.routes.clear());
    expect((await meta(object, "ana", "app", "?refresh=1")).body["frameReason"]).toContain("did not answer");
  });

  it("marks a download as not frameable, also for a file card behind Access, and keeps viewable types", async () => {
    const object = await seed();
    const served = async (headers: Record<string, string>) => {
      await web(object, (sites) =>
        sites.routes.set("https://app.example.com/", () => new Response("bytes", { headers })),
      );
      return (await meta(object, "ana", "app", "?refresh=1")).body;
    };
    for (const type of ["text/html; charset=utf-8", "application/pdf"])
      expect((await served({ "content-type": type }))["frameable"], type).toBe(true);
    expect(await served({ "content-type": "application/vnd.android.package-archive" })).toMatchObject({
      frameable: false,
      frameReason:
        "It serves application/vnd.android.package-archive, which downloads instead of previewing.",
    });
    expect(
      await served({ "content-type": "text/html", "content-disposition": "attachment; filename=a.html" }),
    ).toMatchObject({ frameable: false, frameReason: expect.stringContaining("Content-Disposition") });

    // Behind Access the probe sees no headers: the type of the card's own R2 object decides.
    const stored = async (name: string, contentType: string) => {
      await inDb(object, (sql) =>
        putCard(
          sql,
          legacyCard({
            id: "apk",
            kind: "file",
            placeId: null,
            roomId: "team",
            body: { hostname: "apk.example.com", name },
          }),
        ),
      );
      await runInDurableObject(stub(object), (instance) => {
        instance.bucket.objects.set(`files/apk/${name}`, { text: "bytes", contentType });
        instance.sites.routes.set(
          "https://apk.example.com/",
          redirect("https://team.cloudflareaccess.com/cdn-cgi/access/login"),
        );
      });
      return (await meta(object, "ana", "apk", "?refresh=1")).body["frameReason"];
    };
    expect(await stored("FlorbLauncher-4.1.apk", "application/octet-stream")).toBe(
      "It serves application/octet-stream, which downloads instead of previewing.",
    );
    expect(await stored("guide.pdf", "application/pdf")).toContain("Cloudflare Access");
  });

  it("hides a card that the caller cannot see, and a card with no address", async () => {
    const object = await seed();
    expect((await meta(object, "stranger")).status).toBe(404);
    expect((await meta(object, "bob")).status).toBe(404);
    expect((await meta(object, "ana", "vault")).status).toBe(404);
    expect((await meta(object, "ana", "missing")).status).toBe(404);
    expect((await request(object, "stranger", "/api/cards/app/favicon")).status).toBe(404);
    expect(await web(object, (sites) => sites.calls)).toEqual([]);
  });

  it("serves an SVG favicon in a sandbox, and keeps no favicon that is too large or no image", async () => {
    const object = await seed();
    const withIcon = (body: () => Response) =>
      web(object, (sites) => {
        sites.routes.set("https://app.example.com/", html("<title>T</title>"));
        sites.routes.set("https://app.example.com/favicon.ico", body);
      });
    await withIcon(image(SVG, "image/svg+xml"));
    expect((await meta(object, "ana")).body["faviconUrl"]).toBe("/api/cards/app/favicon");
    const svg = await request(object, "ana", "/api/cards/app/favicon");
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toContain("sandbox");

    for (const body of [
      image(new Uint8Array(101 * 1024).fill(0x89)),
      image(new TextEncoder().encode("<html>")),
    ]) {
      await withIcon(body);
      expect((await meta(object, "ana", "app", "?refresh=1")).body["faviconUrl"]).toBeNull();
      expect((await request(object, "ana", "/api/cards/app/favicon")).status).toBe(404);
    }
  });

  it("uses a private map icon behind Access until a site favicon is available", async () => {
    const object = await seed();
    const bucket = (env as unknown as { RELEASE_BUCKET: R2Bucket }).RELEASE_BUCKET;
    await bucket.put("map-icons/app", SVG);
    await web(object, (sites) => {
      sites.routes.set("https://app.example.com/", redirect("https://example.cloudflareaccess.com/login"));
    });
    expect((await meta(object, "ana")).body).toMatchObject({
      faviconUrl: "/api/cards/app/favicon",
      faviconSource: "fallback",
    });
    expect((await request(object, "stranger", "/api/cards/app/favicon")).status).toBe(404);
    const imageResponse = await request(object, "ana", "/api/cards/app/favicon");
    expect(imageResponse.headers.get("content-security-policy")).toContain("sandbox");
    expect(new Uint8Array(await imageResponse.arrayBuffer())).toEqual(SVG);
    await web(object, (sites) => {
      sites.routes.set("https://app.example.com/", html(""));
      sites.routes.set("https://app.example.com/favicon.ico", image(PNG));
    });
    await meta(object, "ana", "app", "?refresh=1");
    expect(
      new Uint8Array(await (await request(object, "ana", "/api/cards/app/favicon")).arrayBuffer()),
    ).toEqual(PNG);
    await bucket.delete("map-icons/app");
  });

  it("reads the head of a page larger than the cap", async () => {
    const object = await seed();
    await web(object, (sites) =>
      sites.routes.set(
        "https://app.example.com/",
        html(`<title>Big</title><meta name="description" content="${"x".repeat(400 * 1024)}">`),
      ),
    );
    expect((await meta(object, "ana")).body).toMatchObject({ title: "Big", frameable: true });
  });

  it("inlines warm cached siteMeta in GET /api/state only for visible cards matching the current address", async () => {
    const object = await seed();
    await web(object, (sites) =>
      sites.routes.set(
        "https://app.example.com/",
        html(`<title>Warm app</title><meta name="description" content="Inline meta">`),
      ),
    );
    const readStateBody = async (who: Who) =>
      (await (await request(object, who, "/api/state")).json()) as {
        readonly siteMeta: Readonly<Record<string, Record<string, unknown>>>;
      };

    // Cold cache: GET /api/state stays local and returns an empty siteMeta map.
    expect((await readStateBody("ana")).siteMeta).toEqual({});
    expect(await web(object, (sites) => sites.calls)).toEqual([]);

    // Warm the cache via /meta: admin sees it inline, bob (who cannot see `app`) does not.
    const warmed = (await meta(object, "ana")).body;
    expect((await readStateBody("ana")).siteMeta["app"]).toEqual(warmed);
    expect((await readStateBody("bob")).siteMeta["app"]).toBeUndefined();

    // Grant bob view on `app`: bob now receives the warm siteMeta inline too.
    await op(object, "ana", "wire.set", {
      wireId: null,
      targetKind: "card",
      targetId: "app",
      who: "bob",
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
    expect((await readStateBody("bob")).siteMeta["app"]).toEqual(warmed);

    // Changing the card's address invalidates the inline entry instead of serving stale metadata.
    await inDb(object, (sql) =>
      putCard(
        sql,
        legacyCard({
          id: "app",
          kind: "site.static",
          placeId: null,
          roomId: "team",
          body: { hostname: "moved.example.com" },
        }),
      ),
    );
    expect((await readStateBody("ana")).siteMeta["app"]).toBeUndefined();
  });
});

describe("introspection ops (plugins.list, state.read, diagnostics.read)", () => {
  const rpc = async (object: string, who: Who, name: string, args: object) =>
    (await (
      await request(object, who, "/mcp", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      })
    ).json()) as { result: { isError: boolean; structuredContent: OpAnswer } };

  it.each(["HTTP", "MCP"])(
    "keeps %s discovery passive across retries and pending and approved Asks",
    async (transport) => {
      const object = await seed();
      const read = async (who: Who, name: string, args: object = {}) => {
        const input = { _passive: true, ...args };
        return transport === "HTTP"
          ? (await op(object, who, name, input)).body
          : (await rpc(object, who, name, input)).result.structuredContent;
      };
      const key = { cardId: "vault", key: "TOKEN" };
      const value = "synthetic-secret-value";
      expect(
        (
          await op(object, "ana", "values.set", {
            cardId: "vault",
            key: "REGION",
            value: "eu",
            preview: false,
          })
        ).body.ok,
      ).toBe(true);
      expect((await op(object, "ana", "secrets.set", { ...key, value, preview: false })).body.ok).toBe(true);
      await inDb(object, (sql) =>
        putCard(
          sql,
          fixture("groceries", {
            name: "Groceries",
            roomId: "team",
            capabilities: {
              actions: {
                search: {
                  kind: "http",
                  title: "Search",
                  level: "use",
                  url: "https://groceries.invalid/search",
                },
              },
            },
          }),
        ),
      );
      const effects = () =>
        runInDurableObject(stub(object), (instance, { storage: { sql } }) => ({
          valueReads: instance.valueReads,
          machineCalls: instance.machineCalls.length,
          asks: sql.exec("SELECT * FROM asks ORDER BY id").toArray(),
          jobs: sql.exec("SELECT count(*) AS n FROM jobs").one().n,
          receipts: sql.exec("SELECT count(*) AS n FROM command_receipts").one().n,
          revision: getMeta(sql, "graph_revision"),
        }));
      const discover = async () => {
        const before = await effects();
        const result = await read("agent", "state.read");
        expect(result.ok).toBe(true);
        const state = result.data as unknown as StateSummary;
        expect(state.viewer.memberId).toBe("agent");
        expect(state.cards.map((card) => card.id).sort()).toEqual(["app", "groceries", "vault", "worker"]);
        expect(
          state.cards.find((card) => card.id === "groceries")?.capabilities.actions?.config,
        ).toMatchObject({ search: { title: "Search" } });
        expect(JSON.stringify(state)).not.toContain(value);
        expect(await read("agent", "state.read")).toEqual(result);
        expect(await read("ana", "secrets.names", { cardId: "vault" })).toMatchObject({
          ok: true,
          data: { keys: ["REGION", "TOKEN"] },
        });
        expect(await read("agent", "secrets.names", { cardId: "vault" })).toMatchObject({
          ok: false,
          error: { code: "refused" },
        });

        for (const who of ["ana", "agent"] as const) {
          for (const [name, args] of [
            ["secrets.read", key],
            ["secrets.list", { cardId: "vault" }],
            ["action.run", { cardId: "groceries", action: "search" }],
            ["diagnostics.read", { cardId: "app" }],
            ["room.create", { name: "Groceries", parentRoomId: "team" }],
          ] as const) {
            expect(await read(who, name, args), name).toMatchObject({
              ok: false,
              error: { code: "refused" },
            });
          }
        }
        expect(await read("ana", "state.read", { _passive: "true" })).toMatchObject({
          ok: false,
          error: { code: "invalid" },
        });
        expect(await effects()).toEqual(before);
      };
      await discover();
      const ask = await op(object, "agent", "secrets.read", key);
      expect(ask.status).toBe(202);
      await discover();
      const answer = {
        askId: ask.body.askId,
        answer: "approve",
        duration: "once",
        targetScope: "card",
        opScope: "op",
      };
      expect(await read("ana", "ask.answer", answer)).toMatchObject({
        ok: false,
        error: { code: "refused" },
      });
      expect((await op(object, "ana", "ask.answer", answer)).body.ok).toBe(true);
      await discover();
      const beforeRead = (await effects()).valueReads;
      expect((await op(object, "agent", "secrets.read", key)).body).toMatchObject({
        ok: true,
        data: { value },
      });
      expect((await effects()).valueReads).toBeGreaterThan(beforeRead);
      expect((await effects()).asks).toHaveLength(1);
    },
  );

  it("lists the edge plugins with their ops and levels, the machines and the runtime flags", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        legacyCard({
          id: "vps",
          kind: "place",
          placeId: null,
          roomId: "team",
          body: { name: "vps" },
        }),
      ),
    );
    const listed = await op(object, "ana", "plugins.list", {});
    expect(listed.status).toBe(200);
    const data = listed.body.data as unknown as PluginsList;
    const byName = new Map(data.edgePlugins.map((plugin) => [plugin.name, plugin]));
    expect([...byName.keys()]).toEqual([
      "kernel",
      "secrets",
      "values",
      "stores",
      "files",
      "cf-app",
      "plugins",
      "state",
      "diagnostics",
      "identity",
      "deploy",
      "release",
      "device",
      "proxy",
      "accounts",
      "clipboard",
      "actions",
      "copies",
      "backup",
    ]);
    expect(byName.get("identity")?.ops).toEqual([
      { name: "identity.status", level: "view", mode: "call" },
      { name: "identity.set", level: "control", mode: "call" },
    ]);
    expect(byName.get("proxy")).toMatchObject({
      enabled: true,
      looks: ["proxy"],
      ops: [
        { name: "proxy.configure", level: "control", mode: "call" },
        { name: "proxy.issue_token", level: "control", mode: "call" },
        { name: "proxy.revoke_token", level: "control", mode: "call" },
        { name: "proxy.list_tokens", level: "control", mode: "call" },
      ],
    });
    // Backups are off here, so their ops are unknown, and a call says how to turn them on (K-1815).
    expect(byName.get("backup")).toMatchObject({ enabled: false, ops: [] });
    const backup = await op(object, "ana", "backup.run", { cardId: "vps" });
    expect(backup.body).toMatchObject({ ok: false, error: { code: "not-found" } });
    expect(JSON.stringify(backup.body)).toContain("the backup plugin is off. Set KITSHN_V3_BACKUP=1");
    expect(byName.get("kernel")?.ops).toContainEqual({ name: "card.move", level: "control", mode: "call" });
    expect(byName.get("kernel")?.ops).toContainEqual({ name: "ask.answer", level: null, mode: "call" });
    expect(byName.get("secrets")).toMatchObject({
      enabled: true,
      looks: ["vault"],
      ops: expect.arrayContaining([{ name: "secrets.list", level: "control", mode: "call" }]),
    });
    expect(byName.get("cf-app")?.ops).toContainEqual({
      name: "cf-app.logs_live",
      level: "use",
      mode: "call",
    });
    expect(data.machines).toEqual([
      {
        placeId: "vps",
        name: "vps",
        connected: false,
        protocol: "offline",
        version: null,
        os: null,
        plugins: [],
      },
    ]);
    expect(data.runtime).toEqual({
      version: "3.0.0-test",
      host: "kit.example.com",
      zone: "example.com",
      reconcileEnabled: true,
      daemonUpgradeEnabled: false,
      storesConfigured: true,
      backupConfigured: false,
      githubAppConfigured: false,
      cloudflareApiConfigured: true,
      connectedMachines: 0,
      totalMachines: 1,
    });
    // GET /api/plugins is the same op with a bare answer; /mcp serves it too.
    const route = await request(object, "ana", "/api/plugins");
    expect([route.status, await route.json()]).toEqual([200, data]);
    expect((await rpc(object, "ana", "plugins.list", {})).result.structuredContent).toEqual({
      ok: true,
      data,
    });
    // Only an owner of admin holds `view` on it.
    expect((await op(object, "bob", "plugins.list", {})).status).toBe(403);
    expect((await request(object, "bob", "/api/plugins")).status).toBe(403);
  });

  it("lets a passkey-only owner read plugins and diagnostics on the plain login, as the map reads", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID, needsPasskey: true })),
    );
    // As /api/state: the map shows the admin views to this owner without a passkey.
    const state = await request(object, "ana", "/api/state");
    expect([state.status, ((await state.json()) as { admin: boolean }).admin]).toEqual([200, true]);

    // The ops keep the passkey rule of the Wire; only the passkey app proves it.
    const listed = await op(object, "ana", "plugins.list", {});
    expect([listed.status, listed.body.error?.code]).toEqual([403, "passkey"]);
    const diagnosed = await op(object, "ana", "diagnostics.read", {});
    expect([diagnosed.status, diagnosed.body.error?.code]).toEqual([403, "passkey"]);
    const proved = { passkeyRoute: true, passkeyApp: true };
    const plugins = await op(object, "ana", "plugins.list", {}, proved);
    expect(plugins.status).toBe(200);
    const system = await op(object, "ana", "diagnostics.read", {}, proved);
    expect([system.status, system.body.data?.scope]).toEqual([200, "system"]);

    // The map reads answer the same data on the plain login.
    const pluginsRoute = await request(object, "ana", "/api/plugins");
    expect([pluginsRoute.status, await pluginsRoute.json()]).toEqual([200, plugins.body.data]);
    const diagnosticsRoute = await request(object, "ana", "/api/diagnostics");
    expect(diagnosticsRoute.status).toBe(200);
    expect(await diagnosticsRoute.json()).toMatchObject({
      scope: "system",
      plugins: plugins.body.data,
      cloudflare: { problems: [] },
    });
    expect((await request(object, "ana", "/api/diagnostics", { method: "POST", body: "{}" })).status).toBe(
      405,
    );

    // A person who does not own the map, and an agent, read neither.
    for (const path of ["/api/plugins", "/api/diagnostics"]) {
      const refused = await request(object, "bob", path);
      expect([refused.status, ((await refused.json()) as OpAnswer).error?.code]).toEqual([403, "refused"]);
      expect((await request(object, "agent", path)).status).toBe(403);
    }

    // An agent with a passkey-free `view` Wire on the top Room reads the plugins through the op, never the diagnostics.
    await inDb(object, (sql) =>
      putWire(sql, wire("w-agent-view", { targetId: KITSHN_ROOM_ID, who: "agent", level: "view" })),
    );
    const agentPlugins = await request(object, "agent", "/api/plugins");
    expect([agentPlugins.status, await agentPlugins.json()]).toEqual([200, plugins.body.data]);
    expect((await request(object, "agent", "/api/diagnostics")).status).toBe(403);
  });

  it("state.read gives each caller what it reaches, with grants and Wires, for any verifier", async () => {
    const object = await seed();
    const ana = (await op(object, "ana", "state.read", {})).body.data as unknown as StateSummary;
    expect(ana.admin).toBe(true);
    expect(ana.cards.map((card) => card.id).sort()).toEqual(["app", "place-edge", "site", "vault", "worker"]);
    const app = ana.cards.find((card) => card.id === "app")!;
    expect(app).toMatchObject({ look: "file", name: "app.txt", roomId: "team", publicView: false });
    expect(app.status).toEqual({
      status: "unknown",
      facts: [{ label: "Address", value: "app.example.com" }],
    });
    // ana holds `app` twice: through the top Room and through `team`.
    expect(app.grants.map((grant) => grant.leafId).sort()).toEqual(["agent", "ana", "ana", "ci"]);
    expect(
      ana.rooms
        .find((room) => room.id === "team")
        ?.wires.map((wire) => wire.id)
        .sort(),
    ).toEqual(["w-agent", "w-ci", "w-team"]);

    // bob reaches lab only. He controls it, so he sees each grant on it: his own, and the owner's through the top Room.
    const bob = (await op(object, "bob", "state.read", {})).body.data as unknown as StateSummary;
    expect(bob.admin).toBe(false);
    expect(bob.cards.map((card) => card.id)).toEqual(["site"]);
    expect(bob.cards[0]?.grants.map((grant) => grant.leafId)).toEqual(["bob", "ana"]);

    // A token and a repo read their own part too; /api/state stays for people.
    const agent = await rpc(object, "agent", "state.read", {});
    expect(agent.result.isError).toBe(false);
    const agentState = agent.result.structuredContent.data as unknown as StateSummary;
    expect(agentState.viewer).toEqual({ memberId: "agent", name: "agent" });
    expect(agentState.cards.map((card) => card.id).sort()).toEqual(["app", "vault", "worker"]);
    // Every member reads the zone, a stranger too: `kitshn login` needs it, also for a guest.
    expect((await op(object, "stranger", "state.read", {})).body.data).toMatchObject({
      zone: "example.com",
      cards: [],
      rooms: [],
    });

    // An Ask of the agent shows on both sides.
    await op(object, "agent", "card.set_data", { cardId: "app", notes: "x" });
    const asked = (await op(object, "ana", "state.read", {})).body.data as unknown as StateSummary;
    expect(asked.asksToAnswer.map((ask) => ask.op)).toEqual(["card.set_data"]);
    const mine = (await op(object, "agent", "state.read", {})).body.data as unknown as StateSummary;
    expect(mine.myAsks.map((ask) => ask.callerName)).toEqual(["agent"]);
  });

  it("diagnoses one card with its Wires, grants, Cloudflare objects and History", async () => {
    const object = await seed();
    await op(object, "ana", "wire.set", share("app"));
    await settled(object);
    const retryAt = Date.now() + 60000;
    await inDb(object, (sql) => {
      sql.exec(
        "UPDATE cf_objects SET error=?, retry_at=? WHERE kind='dns' AND key='app.example.com'",
        JSON.stringify({ message: "Worker docs holds this address.", attempts: 79, refused: true }),
        retryAt,
      );
    });
    const problem = {
      key: "app.example.com",
      error: "Worker docs holds this address.",
      attempts: 79,
      retryAt,
      // A row that an older kitshn wrote names no effect, so nobody calls it an outage.
      cardId: "app",
      effect: "unknown",
      since: null,
      quietUntil: null,
    };
    expect(await (await request(object, "ana", "/api/diagnostics")).json()).toMatchObject({
      cloudflare: { problems: [problem] },
    });
    // The list has a cap, and it never drops the worst.
    const failure = (effect: string) => JSON.stringify({ message: "refused", attempts: 1, since: 1, effect });
    await runInDurableObject(stub(object), (_, state) => {
      const put = (kind: string, key: string, error: string) =>
        state.storage.sql.exec("INSERT INTO cf_objects(kind, key, error) VALUES(?, ?, ?)", kind, key, error);
      for (let i = 0; i < 100; i++) put("access_app", `c${i}:host${i}`, failure("stale"));
      put("access_policy", "z:people", failure("exposed"));
      put("access_policy", "z:text", "An older kitshn stored only this.");
    });
    const { cloudflare } = (await (await request(object, "ana", "/api/diagnostics")).json()) as Extract<
      Diagnostics,
      { scope: "system" }
    >;
    expect(cloudflare.problems.slice(0, 3).map(({ key, effect }) => [key, effect])).toEqual([
      ["z:people", "exposed"],
      ["z:text", "exposed"],
      ["app.example.com", "unknown"],
    ]);
    expect(cloudflare.problems.length + cloudflare.moreProblems!).toBe(103);
    expect(cloudflare.moreProblems).toBeGreaterThan(0);
    const diagnosis = await op(object, "ana", "diagnostics.read", { cardId: "app" });
    expect(diagnosis.body.data).toMatchObject({
      cloudflare: expect.arrayContaining([expect.objectContaining(problem)]),
    });
    expect(diagnosis.status).toBe(200);
    const data = diagnosis.body.data as Extract<Diagnostics, { scope: "card" }>;
    expect(data).toMatchObject({
      scope: "card",
      card: { id: "app", publicView: true },
      room: { id: "team" },
      parentRoom: null,
      machine: null,
    });
    expect(data.inheritedWires.map((wire) => wire.id).sort()).toEqual([
      "w-agent",
      "w-ci",
      "w-owner",
      "w-team",
    ]);
    expect(data.cloudflare.map((row) => `${row.kind} ${row.key}`)).toEqual(
      expect.arrayContaining([
        "access_app app:app.example.com",
        "dns app.example.com",
        "access_policy app:bypass",
      ]),
    );
    expect(data.cloudflare.every((row) => row.key.startsWith("app:") || row.key === "app.example.com")).toBe(
      true,
    );
    expect(data.changes.map((change) => change.summary)).toEqual([expect.stringContaining("wire.set")]);

    // `view` on the card: everyone views app now, so bob reads it, but he holds nothing on vault; the system view
    // needs `view` on admin.
    expect((await op(object, "bob", "diagnostics.read", { cardId: "app" })).status).toBe(200);
    expect((await op(object, "bob", "diagnostics.read", { cardId: "vault" })).status).toBe(403);
    expect((await op(object, "bob", "diagnostics.read", {})).status).toBe(403);
    expect((await op(object, "ana", "diagnostics.read", { cardId: "nope" })).status).toBe(404);
  });

  it("diagnoses the whole system, also during a Pause, when no other plugin op runs", async () => {
    const object = await seed();
    await op(object, "ana", "card.set_data", { cardId: "app", notes: "x" });
    await op(object, "ana", "pause.set", { paused: true });
    const system = await rpc(object, "ana", "diagnostics.read", {});
    expect(system.result.isError).toBe(false);
    const data = system.result.structuredContent.data as Extract<Diagnostics, { scope: "system" }>;
    expect(data).toMatchObject({
      scope: "system",
      pauseMode: "pause",
      // The members: the five people of `seed` and the built-in `everyone`.
      // The automated sets and Deploy machines (schema 12) count as Members.
      counts: { rooms: 5, cards: 5, members: 6 + AUTO_SETS.length + 1, wires: 5, pendingAsks: 0 },
    });
    expect(data.plugins.runtime.version).toBe("3.0.0-test");
    expect(data.changes.map((change) => change.summary)).toEqual([expect.stringContaining("card.set_data")]);
    expect((await op(object, "ana", "state.read", {})).status).toBe(200);
    expect((await op(object, "ana", "plugins.list", {})).status).toBe(200);
    // A read of the keys still runs; a write waits for Resume.
    expect((await op(object, "ana", "secrets.list", { cardId: "vault" })).status).toBe(200);
    expect(
      (
        await op(object, "ana", "secrets.set", {
          cardId: "vault",
          key: "TOKEN",
          value: "abc",
          preview: false,
        })
      ).status,
    ).toBe(423);
  });

  it("serves the three ops as MCP tools", async () => {
    const object = await seed();
    const response = await request(object, "agent", "/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const { result } = (await response.json()) as { result: { tools: { name: string }[] } };
    expect(result.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["plugins.list", "state.read", "diagnostics.read"]),
    );
  });
});

describe("deploy previews and OIDC isolation", () => {
  it("keeps a production-only plain value out of secrets.list and secrets.inject in a pull request run", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-ci-vault", { targetKind: "card", targetId: "vault", who: "ci", level: "control" }),
      ),
    );
    for (const [key, value, preview] of [
      ["PROD_URL", "https://prod.example.com", false],
      ["PUBLIC", "shown", false],
      ["PUBLIC", "shown-in-pr", true],
    ] as const)
      expect((await op(object, "ana", "values.set", { cardId: "vault", key, value, preview })).body.ok).toBe(
        true,
      );
    const meta = await op(object, "ana", "card.set_capability", {
      cardId: "vault",
      capability: "values_meta",
      config: { keys: { PROD_URL: { allowInPreviews: false } } },
    });
    expect(meta.body.ok).toBe(true);
    const pr42 = { ...people.ci, preview: true, oidcPr: 42 };
    const listed = (await op(object, pr42, "secrets.list", { cardId: "vault" })).body.data as {
      keys: { key: string; value?: string; previewValue?: string }[];
    };
    const entry = (key: string) => listed.keys.find((each) => each.key === key);
    expect(entry("PROD_URL")).toMatchObject({ allowInPreviews: false });
    expect(entry("PROD_URL")?.value).toBeUndefined();
    // A preview sees the value that it would read: the preview value, and no production value beside it.
    expect(entry("PUBLIC")?.value).toBe("shown-in-pr");
    expect(entry("PUBLIC")?.previewValue).toBeUndefined();
    // The production read still shows both.
    const prod = (await op(object, "ana", "secrets.list", { cardId: "vault" })).body.data as typeof listed;
    expect(prod.keys.find((each) => each.key === "PROD_URL")?.value).toBe("https://prod.example.com");

    // All or nothing by default; skipBlocked leaves the production-only key out instead.
    expect((await op(object, pr42, "secrets.inject", { cardId: "vault", keys: null })).body.error?.code).toBe(
      "refused",
    );
    const skipped = await op(object, pr42, "secrets.inject", {
      cardId: "vault",
      keys: null,
      skipBlocked: true,
    });
    expect(skipped.body.data?.["values"]).toEqual(expect.objectContaining({ PUBLIC: "shown-in-pr" }));
    expect(skipped.body.data?.["values"]).not.toHaveProperty("PROD_URL");
  });

  it("lets a pull request run read keys where its Wires reach, with the preview rules of each key", async () => {
    const object = await seed();
    // ci reads the keys of vault and controls nothing.
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-ci-vault", { targetKind: "card", targetId: "vault", who: "ci", ops: ["secrets.read.*"] }),
      ),
    );
    for (const [value, preview] of [
      ["prod-value", false],
      ["pr-value", true],
    ] as const)
      expect(
        (await op(object, "ana", "secrets.set", { cardId: "vault", key: "TOKEN", value, preview })).body.ok,
      ).toBe(true);
    const pr42 = { ...people.ci, preview: true, oidcPr: 42 };
    expect((await op(object, pr42, "secrets.inject", { cardId: "vault", keys: null })).body).toEqual({
      ok: true,
      data: { values: { TOKEN: "pr-value" }, secretKeys: ["TOKEN"], offlineCacheTtlMs: null },
    });
    // The read gives no control: a pull request run still controls only its own preview card,
    // and cannot bind a vault secret via proxy.configure either.
    expect((await op(object, pr42, "card.set_data", { cardId: "vault", notes: "x" })).status).toBe(403);
    await inDb(object, (sql) =>
      putCard(
        sql,
        withCapability(getCard(sql, "app")!, "workload", {
          driver: "site",
          hostname: "app.example.com",
          file: "app.txt",
        }),
      ),
    );
    const ensured = await op(object, pr42, "deploy.preview_ensure", {
      cardId: "app",
      pr: 42,
      hostname: "app-pr-42.example.com",
    });
    expect(ensured.body.ok).toBe(true);
    expect(
      (
        await op(object, pr42, "proxy.configure", {
          cardId: "app-pr-42",
          vaultId: "vault",
          proxy: {
            baseUrl: "https://api.example.com",
            auth: { key: "TOKEN", header: "authorization" },
          },
        })
      ).status,
    ).toBe(403);
  });

  it("starts a new preview card from nothing of its app's config but its driver", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putCard(
        sql,
        withCapability(getCard(sql, "app")!, "workload", {
          driver: "site",
          hostname: "app.example.com",
          file: "app.txt",
          envBindings: { stores: ["vault"] },
          v2: { addresses: ["old.example.com"] },
        }),
      ),
    );
    const pr42 = { ...people.ci, preview: true, oidcPr: 42 };
    const ensured = await op(object, pr42, "deploy.preview_ensure", {
      cardId: "app",
      pr: 42,
      hostname: "app-pr-42.example.com",
    });
    expect(ensured.body.ok).toBe(true);
    expect(await inDb(object, (sql) => getCard(sql, "app-pr-42")?.capabilities.workload?.config)).toEqual({
      driver: "site",
      status: "online",
      address: "app-pr-42.example.com",
      hostnames: ["app-pr-42.example.com"],
    });
  });

  it("cleans up preview wires on preview_remove without breaking loadGraph, and enforces PR isolation + hostname checks", async () => {
    const object = await seed();
    const pr42 = { ...people.ci, preview: true, oidcPr: 42 };
    const prTarget = { ...people.ci, preview: true, oidcPr: null };

    // pull_request_target (preview without oidcPr) fails closed.
    const noPr = await op(object, prTarget, "deploy.preview_ensure", {
      cardId: "app",
      pr: 42,
      hostname: "app-pr-42.example.com",
    });
    expect([noPr.status, noPr.body.error?.code]).toEqual([403, "refused"]);

    // Cannot claim a hostname already owned by another card (app.example.com).
    const hijack = await op(object, pr42, "deploy.preview_ensure", {
      cardId: "app",
      pr: 42,
      hostname: "app.example.com",
    });
    expect([hijack.status, hijack.body.error?.code]).toEqual([403, "refused"]);

    // Cannot control prod card directly from a PR OIDC run.
    const prodMut = await op(object, pr42, "card.set_data", {
      cardId: "app",
      name: "hijacked",
    });
    expect([prodMut.status, prodMut.body.error?.code]).toEqual([403, "refused"]);

    // Valid PR preview ensure succeeds, creates control wire, and lets PR #42 mutate its own preview.
    const ensured = await op(object, pr42, "deploy.preview_ensure", {
      cardId: "app",
      pr: 42,
      hostname: "app-pr-42.example.com",
    });
    expect(ensured.status).toBe(200);
    expect(ensured.body).toEqual({ ok: true, data: { cardId: "app-pr-42", skipped: [] } });
    const ownMut = await setConfig(object, pr42, "app-pr-42", { status: "online" });
    expect(ownMut.status).toBe(200);

    // Another PR (#99) cannot touch PR #42's preview card or remove it.
    const pr99 = { ...people.ci, preview: true, oidcPr: 99 };
    expect((await setConfig(object, pr99, "app-pr-42", { status: "offline" })).status).toBe(403);
    expect((await op(object, pr99, "deploy.preview_remove", { cardId: "app", pr: 42 })).status).toBe(403);

    // Removing the preview deletes its Wire and its cached site metadata cleanly; /api/state (loadGraph) gives 200.
    await putSiteCache(object, "app-pr-42");
    const removed = await op(object, pr42, "deploy.preview_remove", { cardId: "app", pr: 42 });
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ ok: true, data: { removed: true, cardId: "app-pr-42" } });
    expect(await siteCache(object, "app-pr-42")).toEqual([null, null]);
    const state = await request(object, "ana", "/api/state");
    expect(state.status).toBe(200);
  });

  it("allows closed pull_request teardown by signed head_ref (and legacy pre-headRef previews) while blocking other branches, prod cards, and pull_request_target", async () => {
    const object = await seed();
    const openPr = {
      ...people.ci,
      preview: true,
      oidcPr: 42,
      oidcEvent: "pull_request",
      oidcHeadRef: "feat/alpha",
    };
    const closedSame = {
      ...people.ci,
      preview: true,
      oidcPr: null,
      oidcEvent: "pull_request",
      oidcHeadRef: "feat/alpha",
    };
    const closedOther = {
      ...people.ci,
      preview: true,
      oidcPr: null,
      oidcEvent: "pull_request",
      oidcHeadRef: "feat/other",
    };
    const prTarget = {
      ...people.ci,
      preview: true,
      oidcPr: null,
      oidcEvent: "pull_request_target",
      oidcHeadRef: "feat/alpha",
    };

    // Create a cf-app preview card from the open PR (records headRef: "feat/alpha").
    const ensured = await op(object, openPr, "deploy.preview_ensure", {
      cardId: "worker",
      pr: 42,
      hostname: "worker-pr-42.example.com",
    });
    expect(ensured.status).toBe(200);

    // Closed PR cannot create/update previews or mutate cards, nor tear down prod cards.
    expect(
      (
        await op(object, closedSame, "deploy.preview_ensure", {
          cardId: "worker",
          pr: 42,
          hostname: "worker-pr-42.example.com",
        })
      ).status,
    ).toBe(403);
    expect((await setConfig(object, closedSame, "worker-pr-42", { status: "offline" })).status).toBe(403);
    expect((await op(object, closedSame, "cf-app.teardown", { cardId: "worker" })).status).toBe(403);

    // A different branch's closed PR and pull_request_target cannot tear down PR #42's preview.
    expect((await op(object, closedOther, "cf-app.teardown", { cardId: "worker-pr-42" })).status).toBe(403);
    expect(
      (await op(object, closedOther, "deploy.preview_remove", { cardId: "worker", pr: 42 })).status,
    ).toBe(403);
    expect((await op(object, prTarget, "cf-app.teardown", { cardId: "worker-pr-42" })).status).toBe(403);
    expect((await op(object, prTarget, "deploy.preview_remove", { cardId: "worker", pr: 42 })).status).toBe(
      403,
    );

    // Closed PR with matching signed head_ref succeeds on cf-app.teardown and deploy.preview_remove.
    expect((await op(object, closedSame, "cf-app.teardown", { cardId: "worker-pr-42" })).status).toBe(200);
    const removed = await op(object, closedSame, "deploy.preview_remove", { cardId: "worker", pr: 42 });
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ ok: true, data: { removed: true, cardId: "worker-pr-42" } });

    // Idempotent second teardown on already-removed preview returns not-found for teardown and removed: false.
    expect((await op(object, closedSame, "cf-app.teardown", { cardId: "worker-pr-42" })).status).toBe(404);
    const removedAgain = await op(object, closedSame, "deploy.preview_remove", { cardId: "worker", pr: 42 });
    expect(removedAgain.status).toBe(200);
    expect(removedAgain.body).toEqual({ ok: true, data: { removed: false, cardId: "worker-pr-42" } });

    // Legacy preview created without headRef (pre-fix) can be torn down by closed pull_request, never pull_request_target.
    const openLegacy = { ...people.ci, preview: true, oidcPr: 77, oidcEvent: "pull_request" };
    expect(
      (
        await op(object, openLegacy, "deploy.preview_ensure", {
          cardId: "worker",
          pr: 77,
          hostname: "worker-pr-77.example.com",
        })
      ).status,
    ).toBe(200);
    expect((await op(object, prTarget, "deploy.preview_remove", { cardId: "worker", pr: 77 })).status).toBe(
      403,
    );
    expect((await op(object, closedSame, "cf-app.teardown", { cardId: "worker-pr-77" })).status).toBe(200);
    expect((await op(object, closedSame, "deploy.preview_remove", { cardId: "worker", pr: 77 })).status).toBe(
      200,
    );
  });
});

describe("deploy onboarding (Deploy machines, repo leaves, deploy.ensure_card)", () => {
  /** A GitHub Actions run of the repo `acme/shop`, which no owner added yet. */
  const shop = { verifier: "repo", externalId: "acme/shop", oidcRepoId: "777", oidcRunId: "9001" };
  const shopCard = "app-shop-777-prod";
  const machineIds = ["m-a", "m-b", "m-c"] as const;

  /**
   * `seed()` plus the Room Deployments and three machines: Alpha and Bravo are in Deploy machines and Docker, Charlie
   * in no set. Every repo in the set `github:acme` may control Deployments once a member of `approvers` (ana and
   * the agent) approves; an owner put `acme/shop` in it (H4: no repo joins a set by itself). The agent controls
   * Deployments and Alpha, but not Bravo or Charlie.
   */
  async function seedDeploy() {
    const object = await seed();
    await inDb(object, (sql) => {
      putRoom(sql, { id: "deployments", parentRoomId: null, name: "Deployments" });
      machineIds.forEach((id, order) => {
        putCard(
          sql,
          legacyCard({
            id,
            kind: "place",
            placeId: null,
            roomId: "owner",
            body: { name: `machine ${id}`, machine: { order } },
          }),
        );
        putMember(sql, {
          id: `leaf-${id}`,
          kind: "leaf",
          verifier: "place",
          externalId: id,
          body: { name: id },
        });
      });
      for (const id of ["m-a", "m-b"]) {
        addMemberEdge(sql, DEPLOY_SET_ID, `leaf-${id}`);
        addMemberEdge(sql, "place:docker", `leaf-${id}`);
      }
      putMember(sql, { id: "approvers", kind: "set", body: { name: "approvers" } });
      putMember(sql, { id: "github:acme", kind: "set", body: { name: "GitHub acme" } });
      putMember(sql, {
        id: "repo:acme/shop",
        kind: "leaf",
        verifier: "repo",
        externalId: "acme/shop",
        body: { name: "acme/shop", repoId: "777" },
      });
      addMemberEdge(sql, "github:acme", "repo:acme/shop");
      addMemberEdge(sql, "approvers", "ana");
      addMemberEdge(sql, "approvers", "agent");
      putWire(sql, wire("w-acme", { targetId: "deployments", who: "github:acme", asks: "approvers" }));
      putWire(sql, wire("w-agent-deployments", { targetId: "deployments", who: "agent" }));
      putWire(sql, wire("w-agent-m-a", { targetKind: "card", targetId: "m-a", who: "agent" }));
    });
    return object;
  }

  const askOf = async (object: string, who: Who, askId: string | undefined) =>
    (await (await request(object, who, `/api/asks/${askId}`)).json()) as AskView;
  const approve = (askId: string | undefined, choice?: string) => ({
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
    ...(choice === undefined ? {} : { choice }),
  });
  const composeInput = { key: "app", driver: "compose", hostnames: ["shop.example.com"], runsOn: "Docker" };

  it("adds no machine to a card that somebody made with the id of its code meanwhile", async () => {
    const object = await seedDeploy();
    const minted = await op(object, "ana", "machine.join", {});
    const cardId = String(minted.body.data?.placeId);
    const input = { ...composeInput, cardId, driver: "service", hostnames: [] };
    expect((await op(object, "agent", "deploy.ensure_card", input)).body).toMatchObject({ ok: true });
    const before = await inDb(object, (sql) => getCard(sql, cardId));
    const { x: publicKey } = await newMachineKey();
    const refused = await publicJoin(object, "/join/exchange", { code: minted.body.data?.token, publicKey });
    expect(refused.status).toBe(403);
    expect(await inDb(object, (sql) => getCard(sql, cardId))).toEqual(before);
  });

  it("places a service in the requested deploy set without granting host execution", async () => {
    const object = await seedDeploy();
    const input = { ...composeInput, cardId: "service-web", driver: "service", hostnames: [] };
    const placed = await op(object, "agent", "deploy.ensure_card", input);
    expect(placed.body).toMatchObject({ ok: true, data: { placeId: "m-a", created: true } });
    expect(
      await inDb(object, (sql) => getCard(sql, "service-web")?.capabilities.workload?.config),
    ).toMatchObject({ driver: "service" });
    expect(
      (
        await op(object, "agent", "deploy.ensure_card", {
          ...input,
          cardId: "other-service",
          runsOn: "Missing",
        })
      ).body.ok,
    ).toBe(false);
  });

  it("keeps automated sets to their keeper, and knows place.set_labels no more", async () => {
    const object = await seedDeploy();
    expect(
      (await op(object, "ana", "place.set_labels", { placeId: "m-c", labels: ["docker"] })).body.error?.code,
    ).toBe("not-found");
    const edit = await op(object, "ana", "member.set", {
      memberId: "place:docker",
      kind: "set",
      name: "Docker",
      memberIds: ["leaf-m-c"],
    });
    expect([edit.body.error?.code, edit.body.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("automated set that the place plugin keeps"),
    ]);
    expect((await op(object, "ana", "member.delete", { memberId: "all:people" })).body.error?.code).toBe(
      "invalid",
    );
    // An owner edits Deploy machines like any set, and a new person joins People on its own.
    const deploy = await op(object, "ana", "member.set", {
      memberId: DEPLOY_SET_ID,
      kind: "set",
      name: DEPLOY_SET_NAME,
      memberIds: ["leaf-m-a"],
    });
    expect(deploy.body.ok).toBe(true);
    const made = await op(object, "ana", "member.set", {
      memberId: null,
      kind: "leaf",
      name: "Zoe",
      verifier: "person",
      externalId: "zoe@example.com",
    });
    const zoe = made.body.data?.memberId as string;
    expect(await inDb(object, (sql) => store.membersOf(sql, "all:people"))).toContain(zoe);
    // Undo and its Undo keep People true, with no row of the automated set in History.
    const undone = await op(object, "ana", "change.undo", { changeId: made.body.data?.changeId });
    expect(undone.body.ok).toBe(true);
    expect(await inDb(object, (sql) => store.membersOf(sql, "all:people"))).not.toContain(zoe);
    const deleted = await op(object, "ana", "member.delete", { memberId: "bob" });
    expect(deleted.body.ok).toBe(true);
    expect(await inDb(object, (sql) => JSON.stringify(store.recentChanges(sql, 1)[0]?.patch))).not.toContain(
      "all:people",
    );
    expect((await op(object, "ana", "change.undo", { changeId: deleted.body.data?.changeId })).body.ok).toBe(
      true,
    );
    expect(await inDb(object, (sql) => store.membersOf(sql, "all:people"))).toContain("bob");
  });

  const routesInput = {
    cardId: "lan-app",
    gatewayId: "m-b",
    routes: [
      { kind: "http", hostname: "demo.example.org", protocols: ["https"] },
      { kind: "tcp", port: 4242 },
    ],
    serveOffline: true,
  };
  async function seedRoutes() {
    const object = await seedDeploy();
    await inDb(object, (sql) => {
      for (const id of ["m-a", "m-b"])
        putCard(
          sql,
          fixture(id, {
            roomId: "owner",
            capabilities: { place: { ingress: "lan", machine: { clientId: id } } },
          }),
        );
      putCard(
        sql,
        fixture("lan-app", {
          roomId: "team",
          placeId: "m-a",
          capabilities: { workload: { driver: "compose" } },
        }),
      );
    });
    return object;
  }

  it("requires full control of both cards, binds review to listeners and offline service, and disallows lasting approvals", async () => {
    const object = await seedRoutes();
    const run = (who: Who, input: unknown = routesInput) => op(object, who, "routes.configure", input);
    expect((await run("ci")).body.error?.code).toBe("refused");
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("gateway", { who: "ci", targetKind: "card", targetId: "m-b", ops: ["routes.configure"] }),
      ),
    );
    expect((await run("ci")).body.error?.code).toBe("refused");
    await inDb(object, (sql) =>
      putWire(sql, wire("agent-gateway", { who: "agent", targetKind: "card", targetId: "m-b", asks: "ana" })),
    );
    const ask = (await run("agent")).body.askId;
    expect(ask).toBeDefined();
    const review = JSON.stringify(await askOf(object, "ana", ask));
    for (const text of ["demo.example.org", "4242", "reconnection"]) expect(review).toContain(text);
    expect(await askOf(object, "ana", ask)).toMatchObject({
      decision: {
        lines: expect.arrayContaining([
          { text: "Anyone can connect while the app is public.", kind: "public" },
          { text: expect.stringContaining("can outlast revocation"), kind: "final" },
        ]),
        access: "forever",
      },
    });
    expect((await op(object, "ana", "ask.answer", { ...approve(ask), duration: "forever" })).body.ok).toBe(
      false,
    );
    expect((await op(object, "ana", "ask.answer", approve(ask))).body).toMatchObject({ ok: true });
    expect((await run("agent", { ...routesInput, serveOffline: false })).body.ok).toBe(false);
    expect((await run("agent")).body).toMatchObject({ ok: true });
    const revision = await inDb(object, (sql) => store.getMeta(sql, "graph_revision"));
    // The agent needs approval even for workload control. CI controls only the workload directly.
    expect((await run("agent")).body.ok).toBe(false);
    expect((await run("ci")).body).toMatchObject({ ok: true, data: { changeId: null } });
    expect(await inDb(object, (sql) => store.getMeta(sql, "graph_revision"))).toBe(revision);
    expect((await run("ci", { ...routesInput, routes: [] })).body.ok).toBe(false);
    expect((await run("ci", { ...routesInput, serveOffline: false })).body.ok).toBe(false);
    expect((await run("ci", { ...routesInput, routes: [{ kind: "tcp", port: 4243 }] })).body.ok).toBe(false);
  });

  it("keeps gateway consent through Card lookup and an unrelated edit, but not Card recreation", async () => {
    const object = await seedRoutes();
    await inDb(object, (sql) =>
      putWire(sql, wire("ci-gateway", { who: "ci", targetKind: "card", targetId: "m-b", asks: "ana" })),
    );
    const run = (input = routesInput) => op(object, "ci", "routes.configure", input);
    const ask = (await run()).body.askId;
    expect(ask).toBeDefined();
    expect((await op(object, "ana", "ask.answer", approve(ask))).body.ok).toBe(true);
    const revision = () => inDb(object, (sql) => getMeta(sql, "graph_revision"));
    const before = await revision();
    expect(
      (
        await op(object, "ci", "deploy.ensure_card", {
          cardId: "lan-app",
          driver: "compose",
          key: "app",
          hostnames: [],
        })
      ).body,
    ).toMatchObject({ ok: true, data: { created: false } });
    expect(await revision()).toBe(before);
    await inDb(object, (sql) => putRoom(sql, { id: "unrelated", parentRoomId: null, name: "Unrelated" }));
    expect(await revision()).not.toBe(before);
    expect((await run()).body).toMatchObject({ ok: true });
    const changed = { ...routesInput, serveOffline: false };
    const second = (await run(changed)).body.askId;
    expect((await op(object, "ana", "ask.answer", approve(second))).body.ok).toBe(true);
    await inDb(object, (sql) => {
      const original = getCard(sql, "lan-app")!;
      sql.exec("DELETE FROM cards WHERE id='lan-app'");
      putCard(sql, original);
    });
    const recreated = (await run(changed)).body;
    expect(recreated.askId).toBeTruthy();
    expect(recreated.askId).not.toBe(second);
    expect(await inDb(object, (sql) => readRoutes(sql, "m-b" as CardId))).toEqual([]);
  });

  it("upgrades a gateway with pre-existing triggers and retires consent on a gateway rejoin", async () => {
    const object = await seedRoutes();
    await runInDurableObject(stub(object), (_, state) => {
      const { sql } = state.storage;
      sql.exec("DELETE FROM meta WHERE key='v3_additions'");
      sql.exec("DROP TRIGGER gateway_review_delete");
      sql.exec("DROP TRIGGER routes_place_ingress");
      sql.exec("DROP TRIGGER routes_place_client");
      sql.exec("DROP TRIGGER routes_workload_config");
      sql.exec(`CREATE TRIGGER routes_UPDATE AFTER UPDATE OF config ON card_capabilities
        WHEN OLD.capability='place' BEGIN DELETE FROM gateway_routes WHERE gateway_id=OLD.card_id; END`);
      migrateV3(state.storage);
      migrateV3(state.storage);
      putWire(sql, wire("ci-gateway", { who: "ci", targetKind: "card", targetId: "m-b", asks: "ana" }));
    });
    const run = () => op(object, "ci", "routes.configure", routesInput);
    const ask = (await run()).body.askId;
    expect((await op(object, "ana", "ask.answer", approve(ask))).body.ok).toBe(true);
    await inDb(object, (sql) => {
      for (const clientId of ["other", "m-b"])
        sql.exec(
          "UPDATE card_capabilities SET config=json_set(config,'$.machine.clientId',?) WHERE card_id='m-b' AND capability='place'",
          clientId,
        );
    });
    const retry = (await run()).body;
    expect(retry.askId).toBeTruthy();
    expect(retry.askId).not.toBe(ask);
    expect(await inDb(object, (sql) => readRoutes(sql, "m-b" as CardId))).toEqual([]);
  });

  it.each(["move", "rejoin", "replace"] as const)(
    "retires a pending route approval after %s even when the old settings return",
    async (action) => {
      const object = await seedRoutes();
      await inDb(object, (sql) =>
        putWire(sql, wire("ci-gateway", { who: "ci", targetKind: "card", targetId: "m-b", asks: "ana" })),
      );
      const run = () => op(object, "ci", "routes.configure", routesInput);
      const ask = (await run()).body.askId;
      expect((await op(object, "ana", "ask.answer", approve(ask))).body.ok).toBe(true);
      if (action === "replace") {
        for (const routes of [routesInput.routes, []])
          expect(
            (await op(object, "ana", "routes.configure", { ...routesInput, routes, serveOffline: false }))
              .body.ok,
          ).toBe(true);
      } else if (action === "move") {
        for (const placeId of ["m-b", "m-a"])
          expect((await op(object, "ana", "card.set_place", { cardId: "lan-app", placeId })).body.ok).toBe(
            true,
          );
      } else {
        await inDb(object, (sql) => {
          for (const clientId of ["other", "m-a"])
            sql.exec(
              "UPDATE card_capabilities SET config=json_set(config,'$.machine.clientId',?) WHERE card_id='m-a' AND capability='place'",
              clientId,
            );
        });
      }
      const retry = (await run()).body;
      expect(retry.askId).toBeTruthy();
      expect(retry.askId).not.toBe(ask);
      expect(await inDb(object, (sql) => readRoutes(sql, "m-b" as CardId))).toEqual([]);
    },
  );

  it("projects only public LAN routes through independent Wire expiry, Lockdown and withdrawal", async () => {
    const object = await seedRoutes();
    const now = Date.now();
    const read = (at = now, mode: "off" | "lockdown" = "off") =>
      inDb(object, (sql) => gatewayRoutes(loadGraph(sql), readRoutes(sql, "m-b" as CardId), at, mode));
    const configure = (input: unknown) => op(object, "ana", "routes.configure", input);
    expect(
      (await configure({ ...routesInput, routes: [...routesInput.routes, ...routesInput.routes] })).body.error
        ?.code,
    ).toBe("invalid");
    const change = await configure(routesInput);
    expect(change.body).toMatchObject({ ok: true });
    expect((await op(object, "ana", "change.undo", { changeId: change.body.data?.changeId })).body.ok).toBe(
      false,
    );
    expect(await read()).toEqual([]);
    const grant = (id: string, endsAt: number | null, extra: Partial<Wire> = {}) =>
      inDb(object, (sql) =>
        putWire(
          sql,
          wire(id, {
            targetKind: "card",
            targetId: "lan-app",
            level: "view",
            who: "everyone",
            endsAt,
            ...extra,
          }),
        ),
      );
    await grant("ask", null, { asks: "ana" });
    await grant("limited", null, { ops: ["card.read"] });
    expect(await read()).toEqual([]);
    await grant("short", now + 1000);
    await grant("long", now + 2000);
    const expected = { cardId: "lan-app", placeId: "m-a", routes: routesInput.routes };
    expect(await read()).toEqual([{ ...expected, offlineUntil: now + 2000 }]);
    expect(await read(now + 2000)).toEqual([]);
    expect(await read(now, "lockdown")).toEqual([]);
    await grant("permanent", null);
    expect(await read()).toEqual([{ ...expected, offlineUntil: null }]);
    expect((await configure({ ...routesInput, serveOffline: false })).body.ok).toBe(true);
    expect(await read()).toEqual([expected]);
    expect((await configure({ ...routesInput, routes: [] })).body.ok).toBe(true);
    expect(await read()).toEqual([]);
  });

  it("drops routes across moves, Undo, and reuse of a deleted app ID", async () => {
    const object = await seedRoutes();
    const read = () => inDb(object, (sql) => readRoutes(sql, "m-b" as CardId));
    expect((await op(object, "ana", "routes.configure", routesInput)).body.ok).toBe(true);
    const move = await op(object, "ana", "card.set_place", { cardId: "lan-app", placeId: "m-b" });
    expect(move.body.ok).toBe(true);
    expect(
      (await op(object, "ana", "change.undo", { changeId: move.body.data?.changeId })).body,
    ).toMatchObject({ ok: true });
    expect(await read()).toEqual([]);
    expect((await op(object, "ana", "routes.configure", routesInput)).body.ok).toBe(true);
    await inDb(object, (sql) => {
      const original = getCard(sql, "lan-app")!;
      sql.exec("DELETE FROM cards WHERE id='lan-app'");
      putCard(sql, original);
    });
    expect(await read()).toEqual([]);
  });

  it("rejects caller-selected targets, previews and tunnel ingress, and retires routes when ingress changes", async () => {
    const object = await seedRoutes();
    const run = (input: unknown = routesInput) => op(object, "ana", "routes.configure", input);
    expect(
      (
        await run({
          ...routesInput,
          routes: [{ kind: "tcp", port: 80, target: { host: "localhost", port: 12 } }],
        })
      ).body.error?.code,
    ).toBe("invalid");
    await inDb(object, (sql) =>
      putCard(
        sql,
        fixture("preview", {
          roomId: "team",
          placeId: "m-a",
          capabilities: { workload: { driver: "compose" } },
          links: [{ relation: "preview_of", toCardId: "lan-app", config: { pr: 1 } }],
        }),
      ),
    );
    expect((await run({ ...routesInput, cardId: "preview" })).body.error?.code).toBe("invalid");
    const read = () => inDb(object, (sql) => readRoutes(sql, "m-b" as CardId));
    for (const placeId of ["m-a", "m-b"]) {
      expect((await run()).body.ok).toBe(true);
      expect(await read()).toHaveLength(1);
      const changed = await op(object, "ana", "place.set_ingress", { placeId, ingress: "tunnel" });
      expect((await run()).body.error?.code).toBe("invalid");
      expect(changed.body.ok).toBe(true);
      expect((await op(object, "ana", "place.set_ingress", { placeId, ingress: "lan" })).body.ok).toBe(true);
      expect(await read()).toEqual([]);
    }
  });

  /** Machines finish their join: a client and a place leaf. `m-a` keeps tunnel ingress, so it is a shared host. */
  async function joinMachines(object: string, ids: readonly string[] = ["m-a", "m-b"]) {
    await inDb(object, (sql) => {
      for (const id of ids)
        store.patchCapabilityConfig(sql, id, "place", (config) => ({
          ...config,
          machine: { ...(config["machine"] as JsonObject), clientId: id },
        }));
    });
  }
  const workloadOf = (object: string, id: string) =>
    inDb(object, (sql) => getCard(sql, id)?.capabilities.workload?.config ?? null);
  const lanInput = {
    ...composeInput,
    cardId: "nas",
    hostnames: ["nas.home.arpa"],
    ingress: "lan",
  };

  it("creates a LAN workload on a joined shared machine with an external hostname, and refuses the edge", async () => {
    const object = await seedDeploy();
    // Not joined yet: no machine fits, so no card.
    expect((await op(object, "agent", "deploy.ensure_card", lanInput)).body.error).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("A LAN app needs a machine that finished its join."),
    });
    expect(await workloadOf(object, "nas")).toBeNull();
    await joinMachines(object);
    // A LAN app may name a host with DNS and TLS outside the managed zones.
    const made = await op(object, "agent", "deploy.ensure_card", lanInput);
    expect(made.body).toMatchObject({
      ok: true,
      data: { cardId: "nas", created: true, placeId: "m-a", ingress: "lan" },
    });
    expect(await workloadOf(object, "nas")).toMatchObject({ driver: "compose", ingress: "lan" });
    // Edge placements and Workers take no LAN ingress.
    for (const input of [
      { ...lanInput, cardId: "edge-site", driver: "site", runsOn: undefined },
      { ...lanInput, cardId: "edge-worker", driver: "cf-worker", runsOn: undefined },
    ]) {
      const refused = await op(object, "agent", "deploy.ensure_card", JSON.parse(JSON.stringify(input)));
      expect(refused.body.error?.code).toBe("invalid");
      expect(refused.body.error?.message).toContain("LAN workload runs only on a machine");
    }
    // The workload is LAN, its neighbour on the same machine stays tunnel, and nothing reaches Cloudflare for it.
    await inDb(object, (sql) =>
      putCard(
        sql,
        fixture("neighbour", {
          roomId: "team",
          placeId: "m-a",
          capabilities: { workload: { driver: "compose" } },
        }),
      ),
    );
    const graph = await inDb(object, (sql) => loadGraph(sql));
    expect(workloadIngress(graph, graph.cards.get("nas" as CardId)!)).toBe("lan");
    expect(workloadIngress(graph, graph.cards.get("neighbour" as CardId)!)).toBe("tunnel");
    expect([...lanCardsOf(graph)]).toEqual(["nas"]);
    // A redeploy that omits ingress keeps it.
    expect(
      (await op(object, "agent", "deploy.ensure_card", { ...lanInput, ingress: undefined })).body,
    ).toMatchObject({ ok: true, data: { created: false } });
    expect(await workloadOf(object, "nas")).toMatchObject({ ingress: "lan" });
  });

  it("binds a first LAN deploy's approval to its ingress", async () => {
    const object = await seedDeploy();
    await joinMachines(object);
    await inDb(object, (sql) => sql.exec("DELETE FROM wires WHERE id='w-agent-m-a'"));
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-agent-m-a-ask", { targetKind: "card", targetId: "m-a", who: "agent", asks: "ana" }),
      ),
    );
    const asked = await op(object, "agent", "deploy.ensure_card", lanInput);
    expect(asked.status).toBe(202);
    expect(JSON.stringify(await askOf(object, "ana", asked.body.askId))).toContain("ingress: lan");
    const answered = await op(object, "ana", "ask.answer", approve(asked.body.askId, "m-a"));
    expect(answered.body.error?.message ?? "ok").toBe("ok");
    // The approval covers the LAN card only: a tunnel deploy of the same app asks again.
    const tunnel = { ...lanInput, hostnames: ["nas.example.com"], ingress: undefined };
    expect((await op(object, "agent", "deploy.ensure_card", JSON.parse(JSON.stringify(tunnel)))).status).toBe(
      202,
    );
    expect((await op(object, "agent", "deploy.ensure_card", lanInput)).body).toMatchObject({
      ok: true,
      data: { created: true, placeId: "m-a" },
    });
    expect(await workloadOf(object, "nas")).toMatchObject({ ingress: "lan" });
  });

  it("opts an existing app in to LAN ingress with authority over its card and machine, and never drops it", async () => {
    const object = await seedDeploy();
    await joinMachines(object);
    const created = await op(object, "agent", "deploy.ensure_card", { ...composeInput, cardId: "web" });
    expect(created.body.ok).toBe(true);
    const optIn = { ...composeInput, cardId: "web", ingress: "lan", existingPlace: "m-a" };
    expect((await op(object, "ana", "deploy.ensure_card", { ...optIn, cardId: "gone" })).body.ok).toBe(false);
    expect(await workloadOf(object, "gone")).toBeNull();
    expect((await op(object, "ana", "deploy.ensure_card", { ...optIn, existingPlace: "m-b" })).body.ok).toBe(
      false,
    );
    // Control of the card alone cannot open a LAN door on a shared machine.
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob-web", { targetKind: "card", targetId: "web", who: "bob" })),
    );
    expect((await op(object, "bob", "deploy.ensure_card", optIn)).body.ok).toBe(false);
    // With a way to ask, the approver reads that no Undo closes it.
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob-box", { targetKind: "card", targetId: "m-a", who: "bob", asks: "ana" })),
    );
    const asked = await op(object, "bob", "deploy.ensure_card", optIn);
    expect((await askOf(object, "ana", asked.body.askId)).decision).toMatchObject({
      undo: { lost: expect.stringContaining("Undo cannot remove LAN ingress") },
      access: "none",
    });
    // A pull request run never changes it.
    const preview = { ...people.agent, preview: true, oidcPr: 3 };
    expect((await op(object, preview, "deploy.ensure_card", optIn)).body.error?.code).toBe("refused");
    expect(await workloadOf(object, "web")).not.toHaveProperty("ingress");
    const opted = await op(object, "agent", "deploy.ensure_card", optIn);
    expect(opted.body).toMatchObject({
      ok: true,
      data: { cardId: "web", created: false, placeId: "m-a", ingress: "lan" },
    });
    expect(await workloadOf(object, "web")).toMatchObject({ ingress: "lan" });
    const changeId = String(await inDb(object, (sql) => store.recentChanges(sql, 1)[0]?.id));
    // Undo, generic edits and placement on the edge never drop it.
    const undo = await op(object, "ana", "change.undo", { changeId });
    expect(undo.body.ok).toBe(false);
    expect(undo.body.error?.message).toContain("LAN ingress");
    const config = (await workloadOf(object, "web")) as JsonObject;
    const { ingress: _ingress, ...tunnel } = config;
    const edit = await op(object, "ana", "card.set_capability", {
      cardId: "web",
      capability: "workload",
      config: tunnel,
    });
    expect(edit.body.error?.code).toBe("refused");
    expect(
      (await op(object, "ana", "card.set_capability", { cardId: "web", capability: "workload", config })).body
        .ok,
    ).toBe(true);
    expect(
      (
        await op(object, "ana", "card.create", {
          name: "lan by hand",
          roomId: "team",
          placeId: "m-a",
          capabilities: { workload: { driver: "compose", ingress: "lan" } },
        })
      ).body.error?.code,
    ).toBe("invalid");
    // The database refuses a write that would drop it or put it on the edge.
    await expect(
      inDb(object, (sql) =>
        sql.exec(
          "UPDATE card_capabilities SET config=json_remove(config,'$.ingress') WHERE card_id='web' AND capability='workload'",
        ),
      ),
    ).rejects.toThrow(/keeps its LAN ingress/);
    await expect(
      inDb(object, (sql) => sql.exec("UPDATE cards SET place_id='place-edge' WHERE id='web'")),
    ).rejects.toThrow(/only on a machine/);
    expect(await workloadOf(object, "web")).toMatchObject({ ingress: "lan" });
  });

  it("retains LAN ingress across removal attempts and fences older Workers only after opting in", async () => {
    const object = await seedDeploy();
    await joinMachines(object);
    const version = () => inDb(object, (sql) => getMeta(sql, "v3_schema_version"));
    expect(await version()).toBe("19");
    expect((await op(object, "agent", "deploy.ensure_card", lanInput)).body.ok).toBe(true);
    expect(await version()).toBe("20");
    await runInDurableObject(stub(object), (_, state) => {
      expect(migrateV3(state.storage)).toBe(20);
      expect(() => migrateV3(state.storage, 19)).toThrow("no step forward");
    });
    const target = { cardId: "nas", capability: "workload" };
    expect((await op(object, "ana", "card.remove_capability", target)).body.error?.message).toContain("LAN");
    expect(
      (await op(object, "ana", "card.set_capability", { ...target, config: { driver: "compose" } })).body.ok,
    ).toBe(false);
    await expect(
      inDb(object, (sql) =>
        sql.exec("DELETE FROM card_capabilities WHERE card_id='nas' AND capability='workload'"),
      ),
    ).rejects.toThrow(/LAN ingress/);
    expect(await workloadOf(object, "nas")).toMatchObject({ ingress: "lan" });
    expect((await op(object, "ana", "card.delete", { cardId: "nas" })).body.ok).toBe(true);
    expect(await version()).toBe("20");
  });

  it("records LAN route evidence and confirms a LAN Site route without Cloudflare, but never a tunnel neighbour", async () => {
    const object = await seedDeploy();
    await joinMachines(object);
    for (const [cardId, ingress] of [
      ["lan-site", "lan"],
      ["tunnel-site", undefined],
    ] as const) {
      const input = { ...lanInput, cardId, driver: "site", hostnames: [`${cardId}.example.com`], ingress };
      expect(
        (await op(object, "agent", "deploy.ensure_card", JSON.parse(JSON.stringify(input)))).body.ok,
      ).toBe(true);
    }
    const now = Date.now();
    const routed = await inDb(object, (sql) => {
      const graph = loadGraph(sql);
      for (const cardId of ["lan-site", "tunnel-site"])
        sql.exec(
          "INSERT INTO site_releases(revision,card_id,caller,request_id,manifest,state,current,plan,activated,data_ready) VALUES (?,?,?,?,?,'routing',1,?,?,1)",
          `r-${cardId}`,
          cardId,
          "agent",
          `q-${cardId}`,
          "m",
          JSON.stringify({
            hostnames: [`${cardId}.example.com`],
            placeId: "m-a",
            managesData: false,
            retire: null,
            tunnelId: null,
          }),
          routeEvidence(graph, cardId as CardId, now),
        );
      const empty = {
        objects: [],
        heldCards: new Map(),
        missingTokens: [],
        heldTunnels: [],
        keptHostnames: [],
        conflicts: [],
      };
      observeSiteRoutes(sql, pendingSiteRoutes(sql), [], graph, empty, "edge", now, () => true);
      return {
        rows: sql
          .exec<{ card_id: string; routed_at: number | null }>(
            "SELECT card_id,routed_at FROM site_releases ORDER BY card_id",
          )
          .toArray(),
        lan: JSON.parse(routeEvidence(graph, "lan-site" as CardId, now)).ingress,
        tunnel: JSON.parse(routeEvidence(graph, "tunnel-site" as CardId, now)).ingress,
      };
    });
    expect([routed.lan, routed.tunnel]).toEqual(["lan", "tunnel"]);
    expect(routed.rows).toEqual([
      { card_id: "lan-site", routed_at: now },
      { card_id: "tunnel-site", routed_at: null },
    ]);
  });

  it("refuses to move a LAN Site to the edge", async () => {
    const object = await seedDeploy();
    await joinMachines(object);
    const made = await op(object, "agent", "deploy.ensure_card", {
      ...lanInput,
      cardId: "lan-site",
      driver: "site",
    });
    expect(made.body).toMatchObject({ ok: true, data: { placeId: "m-a" } });
    const move = await op(object, "ana", "card.set_place", { cardId: "lan-site", placeId: "place-edge" });
    expect(move.body.error?.message).toContain("LAN workload runs only on a machine");
    expect(await inDb(object, (sql) => getCard(sql, "lan-site")?.placeId)).toBe("m-a");
  });

  it("serves a LAN-only workload of a shared machine through a joined LAN gateway, and only that workload", async () => {
    const object = await seedRoutes();
    // m-a serves tunnel cards too; only its LAN workload may use the gateway.
    expect(
      (await op(object, "ana", "place.set_ingress", { placeId: "m-a", ingress: "tunnel" })).body.ok,
    ).toBe(true);
    await inDb(object, (sql) => {
      store.patchCapabilityConfig(sql, "lan-app", "workload", (config) => ({ ...config, ingress: "lan" }));
      putCard(
        sql,
        fixture("tunnel-app", {
          roomId: "team",
          placeId: "m-a",
          capabilities: { workload: { driver: "compose" } },
        }),
      );
    });
    const run = (input: unknown) => op(object, "ana", "routes.configure", input);
    expect((await run({ ...routesInput, cardId: "tunnel-app" })).body.error?.code).toBe("invalid");
    expect((await run(routesInput)).body.ok).toBe(true);
    const read = () => inDb(object, (sql) => readRoutes(sql, "m-b" as CardId));
    expect(await read()).toHaveLength(1);
    // A config change of the shared machine keeps the binding; a new client or a gateway leaving LAN drops it.
    expect((await op(object, "ana", "place.set_mesh", { placeId: "m-a", mesh: "off" })).body.ok).toBe(true);
    expect(await read()).toHaveLength(1);
    const now = Date.now();
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("public", { targetKind: "card", targetId: "lan-app", level: "view", who: "everyone" }),
      ),
    );
    expect(
      await inDb(object, (sql) =>
        gatewayRoutes(loadGraph(sql), readRoutes(sql, "m-b" as CardId), now, "off"),
      ),
    ).toHaveLength(1);
    // The gateway itself must stay a joined LAN machine.
    expect(
      (await op(object, "ana", "place.set_ingress", { placeId: "m-b", ingress: "tunnel" })).body.ok,
    ).toBe(true);
    expect(await read()).toEqual([]);
    expect((await run(routesInput)).body.error?.code).toBe("invalid");
  });

  it("sets the ingress of a machine with place.set_ingress, and keeps place-edge on tunnel", async () => {
    const object = await seedDeploy();
    const ingressOf = (placeId: string) =>
      inDb(object, (sql) => getCard(sql, placeId)?.capabilities.place?.config["ingress"]);
    const input = { placeId: "m-c", ingress: "lan" };
    expect((await op(object, "bob", "place.set_ingress", input)).body.error?.code).toBe("refused");
    expect(
      (await op(object, "ana", "place.set_ingress", { ...input, placeId: "app" })).body.error?.code,
    ).toBe("invalid");
    expect((await op(object, "ana", "place.set_ingress", input)).body.ok).toBe(true);
    expect(await ingressOf("m-c")).toBe("lan");
    // The machine keeps its key and labels: the op writes only `ingress`.
    expect(
      await inDb(object, (sql) => getCard(sql, "m-c")?.capabilities.place?.config["machine"]),
    ).toBeDefined();
    const edge = await op(object, "ana", "place.set_ingress", { placeId: "place-edge", ingress: "lan" });
    expect(edge.body.error?.code).toBe("invalid");
    expect(await ingressOf("place-edge")).toBe("tunnel");
  });

  it("does not create or bind a repository identity for passive discovery", async () => {
    const object = await seed();
    const unbound = { ...people.ci, oidcRepoId: "123" };
    const missing = { verifier: "repo", externalId: "example/new", oidcRepoId: "456" };
    const args = { _passive: true };
    const revision = () => inDb(object, (sql) => getMeta(sql, "graph_revision"));
    const before = await revision();
    for (const who of [unbound, missing]) {
      for (const [path, body] of [
        ["/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }],
        [
          "/mcp",
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "state.read", arguments: args } },
        ],
        ["/deploy/op/state.read", args],
        ["/api/machines/join-token", args],
      ] as const) {
        expect(
          (await request(object, who, path, { method: "POST", body: JSON.stringify(body) })).status,
        ).toBe(403);
      }
    }
    expect(await revision()).toBe(before);
    expect((await op(object, unbound, "state.read", {})).status).toBe(200);
    expect((await op(object, unbound, "state.read", args)).status).toBe(200);
    expect((await op(object, { ...unbound, oidcRepoId: "789" }, "state.read", args)).status).toBe(403);
  });

  it("makes the leaf repo:<owner/name> with its repo id on the first op call of a repo, in no set (H4)", async () => {
    const object = await seedDeploy();
    const newco = { verifier: "repo", externalId: "newco/thing", oidcRepoId: "4242" };
    // A read makes no leaf.
    expect((await request(object, newco, "/api/asks/pending")).status).toBe(403);
    expect(await inDb(object, (sql) => getMember(sql, "repo:newco/thing"))).toBeNull();
    // An op call makes the leaf with the GitHub id of its repo, even when the rule then refuses the op, and no set.
    expect((await op(object, newco, "card.set_data", { cardId: "app", notes: "x" })).status).toBe(403);
    expect(await inDb(object, (sql) => getMember(sql, "repo:newco/thing"))).toMatchObject({
      kind: "leaf",
      verifier: "repo",
      externalId: "newco/thing",
      body: { name: "newco/thing", repoId: "4242" },
    });
    expect(await inDb(object, (sql) => getMember(sql, "github:newco"))).toBeNull();
    // A new repo of an owner whose set exists stays out of it: only an owner puts a repo in a set, so it gets nothing.
    const other = { verifier: "repo", externalId: "acme/other", oidcRepoId: "888" };
    expect((await op(object, other, "card.set_data", { cardId: "app", notes: "x" })).status).toBe(403);
    expect(await inDb(object, (sql) => membersOf(sql, "github:acme"))).toEqual(["repo:acme/shop"]);
  });

  it("binds a repo leaf to the GitHub id of its repo, so a repo made again under the same name gets nothing (H4)", async () => {
    const object = await seedDeploy();
    // A leaf from before the rule has no id: the first verified run binds it.
    await inDb(object, (sql) =>
      putMember(sql, {
        id: "repo:acme/old",
        kind: "leaf",
        verifier: "repo",
        externalId: "acme/old",
        body: { name: "acme/old" },
      }),
    );
    const old = { verifier: "repo", externalId: "acme/old", oidcRepoId: "555" };
    await op(object, old, "card.set_data", { cardId: "app", notes: "x" });
    expect(await inDb(object, (sql) => getMember(sql, "repo:acme/old")?.body)).toEqual({
      name: "acme/old",
      repoId: "555",
    });
    // The same name with another id is another repo: refused before any op, and the leaf keeps its id.
    const remade = await op(object, { ...shop, oidcRepoId: "999" }, "card.set_data", {
      cardId: "app",
      notes: "x",
    });
    expect(remade.status).toBe(403);
    expect(remade.body.error?.message).toContain("another GitHub id");
    expect(await inDb(object, (sql) => getMember(sql, "repo:acme/shop")?.body)).toEqual({
      name: "acme/shop",
      repoId: "777",
    });
  });

  it("resolves an existing card without an Ask, also for a preview run, and refuses a new card from a preview", async () => {
    const object = await seed();
    const input = { key: "app", driver: "cf-worker", hostnames: [], cardId: "worker" };
    expect((await op(object, "ci", "deploy.ensure_card", input)).body).toEqual({
      ok: true,
      data: { cardId: "worker", created: false, placeId: "place-edge", roomId: null, skipped: [] },
    });
    const preview = { ...people.ci, preview: true, oidcPr: 7 };
    expect((await op(object, preview, "deploy.ensure_card", input)).body.data).toEqual({
      cardId: "worker",
      created: false,
      placeId: "place-edge",
      roomId: null,
      skipped: [],
    });
    expect((await op(object, "bob", "deploy.ensure_card", input)).body.error?.code).toBe("refused");
    const fresh = await op(object, preview, "deploy.ensure_card", { ...input, cardId: "brand-new" });
    expect([fresh.status, fresh.body.error?.code]).toEqual([403, "refused"]);
    expect(await inDb(object, (sql) => getCard(sql, "brand-new"))).toBeNull();
  });

  it("counts the passkey of /op/passkey/deploy.ensure_card when the Wire needs one (K-1723)", async () => {
    const object = await seed();
    // bob controls `lab`, where `site` lives, only with a passkey.
    const existing = { key: "site", driver: "cf-worker", hostnames: [], cardId: "site" };
    expect((await op(object, "bob", "deploy.ensure_card", existing)).body.error?.code).toBe("passkey");
    const passkey = await op(object, "bob", "deploy.ensure_card", existing, {
      passkeyRoute: true,
      passkeyApp: true,
    });
    expect(passkey.body).toMatchObject({ ok: true, data: { cardId: "site", created: false } });
    // First deploy into `lab` also honors the passkey route.
    const fresh = {
      key: "fresh",
      driver: "cf-worker",
      hostnames: [],
      cardId: "fresh",
      suggest: { room: "lab" },
    };
    expect((await op(object, "bob", "deploy.ensure_card", fresh)).body.error?.code).toBe("passkey");
    const created = await op(object, "bob", "deploy.ensure_card", fresh, {
      passkeyRoute: true,
      passkeyApp: true,
    });
    expect(created.body).toMatchObject({ ok: true, data: { cardId: "fresh", created: true } });
  });

  it("creates a new cf-app card after an approved Ask, and reruns the waiting workflow run", async () => {
    const object = await seedDeploy();
    const input = { key: "app", driver: "cf-worker", hostnames: ["shop.example.com"] };
    const asked = await op(object, shop, "deploy.ensure_card", input);
    expect(asked.status).toBe(202);
    expect(asked.body).not.toHaveProperty("requestRecovery");
    const retry = await request(object, shop, "/op/deploy.ensure_card", {
      method: "POST",
      headers: { "x-kitshn-request-id": "ensure-shop" },
      body: JSON.stringify(input),
    });
    expect(await retry.json()).toMatchObject({ askId: asked.body.askId, requestRecovery: "unavailable" });
    expect((await askOf(object, "ana", asked.body.askId)).choices).toBeNull();
    expect((await op(object, "ana", "ask.answer", approve(asked.body.askId))).body.ok).toBe(true);
    await until(async () =>
      (await runInDurableObject(stub(object), (instance) => instance.reruns)).includes("777 9001"),
    );
    const created = await op(object, shop, "deploy.ensure_card", input);
    expect(created.body).toEqual({
      ok: true,
      data: { cardId: shopCard, created: true, placeId: "place-edge", roomId: "deployments", skipped: [] },
    });
    expect(await inDb(object, (sql) => getCard(sql, shopCard))).toMatchObject({
      roomId: "deployments",
      placeId: "place-edge",
      capabilities: {
        workload: {
          config: {
            driver: "cf-worker",
            repoId: "777",
            appKey: "app",
            hostnames: ["shop.example.com"],
            script: expect.any(String),
          },
        },
      },
    });
    // The repo controls its new card, so the next deploy resolves it at once.
    expect((await op(object, shop, "deploy.ensure_card", input)).body.data).toMatchObject({
      cardId: shopCard,
      created: false,
      placeId: "place-edge",
    });
  });

  /** `seedDeploy()` plus the secret store `shop-vault` in Deployments, which the repo controls once approved. */
  async function seedShopVault() {
    const object = await seedDeploy();
    await inDb(object, (sql) =>
      putCard(
        sql,
        legacyCard({
          id: "shop-vault",
          kind: "secret-store",
          placeId: null,
          roomId: "deployments",
          body: {},
        }),
      ),
    );
    return object;
  }
  const storeSet = { cardId: "shop-vault", key: "TOKEN", value: "abc", preview: false };

  it("pushes a new Ask to the unmuted devices of its approvers, and drops a device that is gone", async () => {
    const object = await seedShopVault();
    const device = (id: string): PushDevice => ({
      id,
      endpoint: `https://push.example.com/${id}`,
      keys: { p256dh: "p-key", auth: "a-key" },
      label: null,
      createdAt: 1,
    });
    const jwk = await generateVapidJwk();
    await inDb(object, (sql) => {
      putMeta(sql, VAPID_META_KEY, jwk);
      writeDevices(sql, "ana", [device("ana-phone"), device("ana-gone")]);
      writeDevices(sql, "agent", [device("agent-phone")]);
      writeDevices(sql, "bob", [device("bob-phone")]);
    });
    // The agent answers Asks of acme too, but muted them; bob answers none.
    const muted = await request(object, "agent", "/api/notifications/mute", {
      method: "POST",
      body: JSON.stringify({ kind: "ask", until: "forever" }),
    });
    expect(muted.status).toBe(200);

    const asked = await op(object, shop, "secrets.set", storeSet);
    expect(asked.status).toBe(202);
    const askId = String(asked.body.askId);
    const pushes = () => runInDurableObject(stub(object), (instance) => [...instance.pushes]);
    await until(async () => (await pushes()).length === 2);
    const message = {
      id: `ask:${askId}`,
      tag: `ask:${askId}`,
      title: expect.stringMatching(/ wants to change the values in shop-vault$/),
      body: "set the secret TOKEN of shop-vault (preview value: false)",
      path: `/ask/${askId}`,
    };
    expect((await pushes()).toSorted((a, b) => a.endpoint.localeCompare(b.endpoint))).toEqual([
      { endpoint: "https://push.example.com/ana-gone", message },
      { endpoint: "https://push.example.com/ana-phone", message },
    ]);
    // The 410 device goes; the others stay.
    const devicesOf = (who: string) =>
      inDb(object, (sql) => {
        const blob = getPluginKv(sql, "push", who);
        const list = blob === null ? [] : (JSON.parse(new TextDecoder().decode(blob)) as PushDevice[]);
        return list.map((each) => each.id);
      });
    await until(async () => (await devicesOf("ana")).length === 1);
    expect(await devicesOf("ana")).toEqual(["ana-phone"]);
    expect(await devicesOf("agent")).toEqual(["agent-phone"]);

    // The re-send of the same call joins the pending Ask, so it pushes nothing new.
    expect((await op(object, shop, "secrets.set", storeSet)).body.askId).toBe(askId);
    expect(await pushes()).toHaveLength(2);
  });

  it("names the card in the push and the bell only for an approver who sees it", async () => {
    const object = await seedShopVault();
    const jwk = await generateVapidJwk();
    const device = (id: string): PushDevice => ({
      id,
      endpoint: `https://push.example.com/${id}`,
      keys: { p256dh: "p-key", auth: "a-key" },
      label: null,
      createdAt: 1,
    });
    await inDb(object, (sql) => {
      putMeta(sql, VAPID_META_KEY, jwk);
      // Both answer for acme, and the agent holds no Wire on the card.
      deleteWire(sql, "w-agent-deployments");
      writeDevices(sql, "ana", [device("ana")]);
      writeDevices(sql, "agent", [device("agent")]);
    });
    expect((await op(object, shop, "secrets.set", storeSet)).status).toBe(202);
    const pushes = () => runInDurableObject(stub(object), (instance) => [...instance.pushes]);
    await until(async () => (await pushes()).length === 2);
    const pushed = new Map(
      (await pushes()).map(({ endpoint, message }) => [
        endpoint.split("/").at(-1),
        (message as { title: string }).title,
      ]),
    );
    expect(pushed.get("ana")).toMatch(/ wants to change the values in shop-vault$/);
    expect(pushed.get("agent")).toMatch(/ wants to change the values in a card$/);
    for (const who of ["ana", "agent"] as const) {
      const bell = (await (await request(object, who, "/api/notifications")).json()) as {
        events: { kind: string; title: string }[];
      };
      expect(bell.events.find((event) => event.kind === "ask")?.title).toBe(pushed.get(who));
    }
  });

  it("reruns the waiting workflow run after any approved Ask of a GitHub Actions run", async () => {
    const object = await seedShopVault();
    const asked = await op(object, shop, "secrets.set", storeSet);
    expect(asked.status).toBe(202);
    const reruns = () => runInDurableObject(stub(object), (instance) => [...instance.reruns]);
    expect((await op(object, "ana", "ask.answer", approve(asked.body.askId))).body.ok).toBe(true);
    await until(async () => (await reruns()).includes("777 9001"));
    // The rerun runs the approved call once.
    expect((await op(object, shop, "secrets.set", storeSet)).body.ok).toBe(true);
    // A run with no verified run id has nothing to rerun.
    const manual = { verifier: "repo", externalId: "acme/shop" };
    const again = await op(object, manual, "secrets.set", { ...storeSet, value: "def" });
    expect((await op(object, "ana", "ask.answer", approve(again.body.askId))).body.ok).toBe(true);
    expect(await reruns()).toEqual(["777 9001"]);
  });

  it("refuses an approved machine that left Deploy machines before creation", async () => {
    const object = await seedDeploy();
    const asked = await op(object, shop, "deploy.ensure_card", composeInput);
    expect((await op(object, "ana", "ask.answer", approve(asked.body.askId, "m-a"))).body.ok).toBe(true);
    const removed = await op(object, "ana", "member.set", {
      memberId: DEPLOY_SET_ID,
      kind: "set",
      name: DEPLOY_SET_NAME,
      memberIds: ["leaf-m-b"],
    });
    expect(removed.body.ok).toBe(true);
    const view = await askOf(object, "ana", asked.body.askId);
    expect(view.choices?.map((choice) => choice.id)).toEqual(["m-b"]);
    const created = await op(object, shop, "deploy.ensure_card", composeInput);
    expect(created.body.error?.code).toBe("refused");
    expect(await inDb(object, (sql) => getCard(sql, shopCard))).toBeNull();
  });

  it("lists matching machines live in the Ask, so a machine added to the sets later can be chosen", async () => {
    const object = await seedDeploy();
    const asked = await op(object, shop, "deploy.ensure_card", composeInput);
    expect(asked.status).toBe(202);
    const before = await askOf(object, "ana", asked.body.askId);
    expect(before.placeRunsOn).toEqual("Docker");
    expect(before.choices?.[0]?.sets).toEqual([DEPLOY_SET_NAME, "Docker", "Machines"]);
    expect(before.choices?.map((choice) => choice.id)).toEqual(["m-a", "m-b"]);
    expect((await op(object, "ana", "ask.answer", approve(asked.body.askId, "m-c"))).body.error?.code).toBe(
      "invalid",
    );

    // The owner offers Charlie to deploys, and its daemon reports Docker.
    expect(
      (
        await op(object, "ana", "member.set", {
          memberId: DEPLOY_SET_ID,
          kind: "set",
          name: DEPLOY_SET_NAME,
          memberIds: ["leaf-m-a", "leaf-m-b", "leaf-m-c"],
        })
      ).body.ok,
    ).toBe(true);
    await inDb(object, (sql) => addMemberEdge(sql, "place:docker", "leaf-m-c"));
    const after = await askOf(object, "ana", asked.body.askId);
    expect(after.choices?.map((choice) => choice.id)).toEqual(["m-a", "m-b", "m-c"]);
    // A pending read lists the same live choices.
    const pending = (await (await request(object, "ana", "/api/asks/pending")).json()) as { asks: AskView[] };
    expect(
      pending.asks.find((ask) => ask.id === asked.body.askId)?.choices?.map((choice) => choice.id),
    ).toEqual(["m-a", "m-b", "m-c"]);
    // Several machines match, so the approver names one.
    expect((await op(object, "ana", "ask.answer", approve(asked.body.askId))).body.error?.code).toBe(
      "invalid",
    );
    expect((await op(object, "ana", "ask.answer", approve(asked.body.askId, "m-c"))).body.ok).toBe(true);
    expect((await askOf(object, "ana", asked.body.askId)).chosenPlaceId).toBe("m-c");
    // The repository may not see the machine (`map/hidden-machine`).
    expect((await askOf(object, shop, asked.body.askId)).chosenPlaceId).toBe(HIDDEN_PLACE_ID);

    const created = await op(object, shop, "deploy.ensure_card", composeInput);
    expect(created.body).toMatchObject({
      ok: true,
      data: { cardId: shopCard, created: true, placeId: HIDDEN_PLACE_ID },
    });
    expect(await inDb(object, (sql) => getCard(sql, shopCard))).toMatchObject({
      placeId: "m-c",
      roomId: "deployments",
      capabilities: { workload: { config: { driver: "compose", project: shopCard, repoId: "777" } } },
    });
    const grant = await inDb(object, (sql) => getWire(sql, `w:${shopCard}:deploy:repo_acme_shop`));
    expect(grant).toMatchObject({
      targetKind: "card",
      targetId: shopCard,
      who: "repo:acme/shop",
      level: "control",
    });
  });

  it("shows an Ask whose runsOn names no Member any more with no machine, and never fails the read", async () => {
    const object = await seedDeploy();
    await inDb(object, (sql) => {
      putMember(sql, { id: "nightly", kind: "set", body: { name: "Nightly" } });
      addMemberEdge(sql, "nightly", "leaf-m-a");
    });
    const asked = await op(object, shop, "deploy.ensure_card", { ...composeInput, runsOn: "Nightly" });
    expect(asked.status).toBe(202);
    expect((await askOf(object, "ana", asked.body.askId)).choices?.map((choice) => choice.id)).toEqual([
      "m-a",
    ]);
    // An Ask from before schema 12 names a label that is no Member, as this one does once its set goes.
    await inDb(object, (sql) => store.deleteMember(sql, "nightly"));
    const view = await askOf(object, "ana", asked.body.askId);
    expect([view.placeRunsOn, view.choices]).toEqual(["Nightly", []]);
    const answered = await op(object, "ana", "ask.answer", approve(asked.body.askId, "m-a"));
    expect([answered.body.error?.code, answered.body.error?.message]).toEqual([
      "invalid",
      expect.stringContaining('named "Nightly"'),
    ]);
  });

  it("lets an approver choose only a machine that the approver controls (Guardrail 2)", async () => {
    const object = await seedDeploy();
    const asked = await op(object, shop, "deploy.ensure_card", composeInput);
    const view = await askOf(object, "agent", asked.body.askId);
    expect(view.choices?.map(({ id, canApprove }) => [id, canApprove])).toEqual([
      ["m-a", true],
      // m-b fits too, and `agent` may not see it.
    ]);
    const onBravo = await op(object, "agent", "ask.answer", approve(asked.body.askId, "m-b"));
    expect([onBravo.status, onBravo.body.error?.code]).toEqual([403, "refused"]);
    expect((await op(object, "agent", "ask.answer", approve(asked.body.askId, "m-a"))).body.ok).toBe(true);
    expect((await op(object, shop, "deploy.ensure_card", composeInput)).body.data).toMatchObject({
      cardId: shopCard,
      created: true,
    });
    expect(await placeOf(object, shopCard)).toBe("m-a");
  });

  /** The Wires that approvals granted to the repo `acme/shop`, as `<target kind>:<target id>`. */
  const shopWires = (object: string) =>
    inDb(object, (sql) =>
      sql
        .exec<{ target: string }>(
          "SELECT target_kind || ':' || target_id AS target FROM wires WHERE who = 'repo:acme/shop' AND id NOT LIKE 'w:%' ORDER BY target",
        )
        .toArray()
        .map((row) => row.target),
    );

  it("binds hostnames and Room to the approval, so a changed call makes a new Ask", async () => {
    const object = await seedDeploy();
    const input = { key: "app", driver: "cf-worker", hostnames: ["shop.example.com"] };
    const asked = await op(object, shop, "deploy.ensure_card", input);
    const view = await askOf(object, "ana", asked.body.askId);
    expect(view.text).toContain("shop.example.com");
    expect(view.text).toContain("(deployments)");
    expect((await op(object, "ana", "ask.answer", approve(asked.body.askId))).body.ok).toBe(true);
    for (const tampered of [
      { ...input, hostnames: ["evil.example.com"] },
      { ...input, suggest: { room: "team" } },
    ]) {
      const replay = await op(object, shop, "deploy.ensure_card", tampered);
      // A new Ask, or a refusal where the repo cannot ask (team): never the approved one.
      expect(replay.body.ok, JSON.stringify(tampered)).toBe(false);
      expect(replay.body.askId, JSON.stringify(tampered)).not.toBe(asked.body.askId);
    }
    expect(await inDb(object, (sql) => getCard(sql, shopCard))).toBeNull();
    // The call that was approved still runs once.
    expect((await op(object, shop, "deploy.ensure_card", input)).body.data).toMatchObject({ created: true });
  });

  it("honours X-Kitshn-No-Ask on deploy.ensure_card without creating an Ask or spending an approval", async () => {
    const object = await seedDeploy();
    const input = { key: "app", driver: "cf-worker", hostnames: ["shop.example.com"] };
    const noAskEnsure = async () => {
      const response = await request(object, shop, "/op/deploy.ensure_card", {
        method: "POST",
        body: JSON.stringify(input),
        headers: { "x-kitshn-no-ask": "1" },
      });
      return { status: response.status, body: (await response.json()) as OpAnswer };
    };
    const asks = () => inDb(object, (sql) => sql.exec("SELECT count(*) AS n FROM asks").one()["n"]);
    expect(await noAskEnsure()).toEqual({
      status: 403,
      body: { ok: false, error: { code: "refused", message: "Skipped because X-Kitshn-No-Ask is set." } },
    });
    expect(await asks()).toBe(0);
    // An approved first deploy stays unused when a subsequent call carries X-Kitshn-No-Ask: 1.
    const asked = await op(object, shop, "deploy.ensure_card", input);
    expect(asked.status).toBe(202);
    expect((await op(object, "ana", "ask.answer", approve(asked.body.askId))).body.ok).toBe(true);
    expect((await noAskEnsure()).status).toBe(403);
    expect(await inDb(object, (sql) => getCard(sql, shopCard))).toBeNull();
    // The real deploy call then consumes the approval and creates the card.
    expect((await op(object, shop, "deploy.ensure_card", input)).body.data).toMatchObject({ created: true });
  });

  it("puts the approver's machine in place of the machine that the Ask named, and grants only that one", async () => {
    const object = await seedDeploy();
    await inDb(object, (sql) => {
      // The repo holds the Room, so the Ask goes to the approver of Alpha (bob), who controls only Bravo.
      putWire(sql, wire("w-acme", { targetId: "deployments", who: "github:acme" }));
      putMember(sql, { id: "machine-approvers", kind: "set", body: { name: "machine approvers" } });
      addMemberEdge(sql, "machine-approvers", "bob");
      putWire(
        sql,
        wire("w-acme-m-a", {
          targetKind: "card",
          targetId: "m-a",
          who: "github:acme",
          asks: "machine-approvers",
        }),
      );
      putWire(sql, wire("w-bob-m-b", { targetKind: "card", targetId: "m-b", who: "bob" }));
      putWire(sql, wire("w-bob-deployments", { targetId: "deployments", who: "bob" }));
    });
    const asked = await op(object, shop, "deploy.ensure_card", composeInput);
    expect(asked.status).toBe(202);
    const timed = { ...approve(asked.body.askId, "m-b"), duration: "1h" };
    expect((await op(object, "bob", "ask.answer", timed)).body).toMatchObject({
      ok: true,
      data: { grants: { wireIds: [expect.any(String)] } },
    });
    expect(await shopWires(object)).toEqual(["card:m-b"]);
    expect((await op(object, shop, "deploy.ensure_card", composeInput)).body.data).toMatchObject({
      cardId: shopCard,
      created: true,
      placeId: "m-b",
    });
  });

  it("keeps a timed grant on a chosen machine in Private on the machine card", async () => {
    const object = await seedDeploy();
    await inDb(object, (sql) => {
      const machine = getCard(sql, "m-a");
      if (machine === null) throw new Error("no m-a");
      putCard(sql, { ...machine, roomId: "private" });
    });
    const asked = await op(object, shop, "deploy.ensure_card", composeInput);
    const timed = { ...approve(asked.body.askId, "m-a"), duration: "1h", targetScope: "room" };
    expect((await op(object, "ana", "ask.answer", timed)).body.ok).toBe(true);
    // The Room of the app widens to a Room Wire; the machine stays a card Wire.
    expect(await shopWires(object)).toEqual(["card:m-a", "room:deployments"]);
  });

  it("places the card on the approver's choice even when the repo also controls another machine", async () => {
    const object = await seedDeploy();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-acme-m-a-direct", { targetKind: "card", targetId: "m-a", who: "github:acme" })),
    );
    const asked = await op(object, shop, "deploy.ensure_card", composeInput);
    expect(asked.status).toBe(202);
    // A timed approval gives the Room, so the next call alone would run on Alpha, which the repo controls.
    const timed = { ...approve(asked.body.askId, "m-b"), duration: "1h" };
    expect((await op(object, "ana", "ask.answer", timed)).body.ok).toBe(true);
    expect((await op(object, shop, "deploy.ensure_card", composeInput)).body.data).toMatchObject({
      cardId: shopCard,
      created: true,
      placeId: "m-b",
    });
  });

  it("keeps a one-time approval when a retry comes during a pause", async () => {
    const object = await seedDeploy();
    const asked = await op(object, shop, "deploy.ensure_card", composeInput);
    expect((await op(object, "ana", "ask.answer", approve(asked.body.askId, "m-a"))).body.ok).toBe(true);
    await inDb(object, (sql) => putMeta(sql, "pause_mode", "pause"));
    const paused = await op(object, shop, "deploy.ensure_card", composeInput);
    expect([paused.status, paused.body.error?.code]).toEqual([423, "paused"]);
    await inDb(object, (sql) => putMeta(sql, "pause_mode", "off"));
    expect((await op(object, shop, "deploy.ensure_card", composeInput)).body.data).toMatchObject({
      cardId: shopCard,
      created: true,
    });
    expect(await placeOf(object, shopCard)).toBe("m-a");
  });

  it("makes no repo leaf on a GET to /op, and refuses a repo name that is not owner/name", async () => {
    const object = await seedDeploy();
    const get = await request(object, { verifier: "repo", externalId: "newco/thing" }, "/op/card.set_data");
    // No leaf, so no Member holds the identity: the GET is refused before it reaches the op route.
    expect(get.status).toBe(403);
    expect(await inDb(object, (sql) => getMember(sql, "repo:newco/thing"))).toBeNull();
    const bad = await op(object, { verifier: "repo", externalId: "no-slash" }, "card.set_data", {
      cardId: "app",
      notes: "x",
    });
    expect(bad.status).toBe(403);
    expect(await inDb(object, (sql) => getMember(sql, "github:no-slash"))).toBeNull();
    // An upper-case repo name gets the same lower-case leaf.
    await op(object, { ...shop, externalId: "Acme/Shop" }, "card.set_data", {
      cardId: "app",
      notes: "x",
    });
    expect(await inDb(object, (sql) => membersOf(sql, "github:acme"))).toEqual(["repo:acme/shop"]);
  });

  it("takes only a recipe app key", async () => {
    const object = await seedDeploy();
    const input = { ...composeInput, key: "x".repeat(100) };
    const asked = await op(object, shop, "deploy.ensure_card", input);
    expect(asked.body.askId).toBeTruthy();
    expect((await op(object, "ana", "ask.answer", approve(asked.body.askId, "m-a"))).body.ok).toBe(true);
    const created = await op(object, shop, "deploy.ensure_card", input);
    expect(created.body.data).toMatchObject({ created: true, placeId: HIDDEN_PLACE_ID });
    expect((await op(object, shop, "deploy.ensure_card", input)).body.data).toMatchObject({
      cardId: created.body.data?.cardId,
      created: false,
    });
    for (const key of ["App", "-x", "a/b", ""])
      expect(
        (await op(object, shop, "deploy.ensure_card", { ...composeInput, key })).body.error?.code,
        key,
      ).toBe("invalid");
  });

  it("enforces PR preview trust in the DO: trusts same-repo pull_request bots, gates pull_request_target and repo card policies with 403", async () => {
    const object = await seed();
    const input = { key: "app", driver: "cf-worker", hostnames: [], cardId: "worker" };
    const botPr = (extra: Partial<Identity> = {}): Identity => ({
      ...people.ci,
      preview: true,
      oidcPr: 327,
      oidcRepoId: "42",
      oidcRunId: "55501",
      oidcActor: "tick3d-agents[bot]",
      oidcActorId: "341341597",
      oidcEvent: "pull_request",
      oidcOwner: "example",
      ...extra,
    });

    // Default (`same-repo`): a same-repo pull_request from a bot actor passes without blocking.
    expect((await op(object, botPr(), "deploy.ensure_card", input)).status).toBe(200);

    // `pull_request_target` from an untrusted actor returns 403 naming the actor and run (not 401).
    const prTarget = botPr({ oidcEvent: "pull_request_target", oidcRunId: "55502" });
    const blockedTarget = await op(object, prTarget, "deploy.ensure_card", input);
    expect(blockedTarget.status).toBe(403);
    expect(blockedTarget.body.error?.message).toContain("tick3d-agents[bot]");
    expect(blockedTarget.body.error?.message).toContain("55502");

    // Allowing that specific run in SQLite (`github.rerun_on_allow`) lets the rerun pass.
    await inDb(object, (sql) => sqlAllowedRuns(sql).allow("example/app", "55502"));
    expect((await op(object, prTarget, "deploy.ensure_card", input)).status).toBe(200);

    // A repo card with `previewTrust: "strict"` gates even same-repo pull_request runs until the actor is trusted.
    await inDb(object, (sql) =>
      putCard(
        sql,
        legacyCard({
          id: "repo-example-app",
          kind: "repo",
          placeId: null,
          roomId: "team",
          body: { repo: "example/app", repoId: "42", previewTrust: "strict" },
        }),
      ),
    );
    const strictBlocked = await op(object, botPr({ oidcRunId: "55503" }), "deploy.ensure_card", input);
    expect(strictBlocked.status).toBe(403);
    expect(strictBlocked.body.error?.message).toContain("trustedActors");

    // Adding the actor to `trustedActors` on the repo card allows it in strict mode.
    await inDb(object, (sql) =>
      putCard(
        sql,
        legacyCard({
          id: "repo-example-app",
          kind: "repo",
          placeId: null,
          roomId: "team",
          body: {
            repo: "example/app",
            repoId: "42",
            previewTrust: "strict",
            trustedActors: ["tick3d-agents[bot]"],
          },
        }),
      ),
    );
    expect((await op(object, botPr({ oidcRunId: "55503" }), "deploy.ensure_card", input)).status).toBe(200);

    // `blockedActors` on the repo card blocks a specific actor even in `same-repo` mode.
    await inDb(object, (sql) =>
      putCard(
        sql,
        legacyCard({
          id: "repo-example-app",
          kind: "repo",
          placeId: null,
          roomId: "team",
          body: {
            repo: "example/app",
            repoId: "42",
            previewTrust: "same-repo",
            blockedActors: ["tick3d-agents[bot]"],
          },
        }),
      ),
    );
    const actorBlocked = await op(object, botPr({ oidcRunId: "55504" }), "deploy.ensure_card", input);
    expect(actorBlocked.status).toBe(403);
    expect(actorBlocked.body.error?.message).toContain("blockedActors");

    // C2 + H3: a card that names the same owner/name with another repo id gives the run no policy at all, so a
    // trustedActors list there never trusts the run; the strict card of repo id 42 above is gone.
    await inDb(object, (sql) =>
      putCard(
        sql,
        legacyCard({
          id: "repo-example-app",
          kind: "repo",
          placeId: null,
          roomId: "team",
          body: { repo: "example/app", repoId: "999", previewTrust: "strict" },
        }),
      ),
    );
    expect((await op(object, botPr({ oidcRunId: "55505" }), "deploy.ensure_card", input)).status).toBe(200);
  });

  it("writes the repo capability only through github.link_repo, never card.create or card.set_capability", async () => {
    const object = await seed();
    const create = await op(object, "ana", "card.create", {
      name: "repo",
      roomId: "team",
      placeId: null,
      capabilities: { repo: { repo: "example/app", repoId: "42", trustedActors: ["mallory"] } },
    });
    expect([create.body.error?.code, create.body.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("github.link_repo"),
    ]);
    const set = await op(object, "ana", "card.set_capability", {
      cardId: "app",
      capability: "repo",
      config: { repo: "example/app", repoId: "42" },
    });
    expect(set.body.error?.code).toBe("invalid");
  });

  it("runs a push as the repo only on a trusted ref, by the trustedRefs of its repo card (H4)", async () => {
    const object = await seed();
    // The Worker marks a run of an untrusted ref (by the default refs) as a preview; the kernel sets it again.
    const push = (ref: string, preview: boolean, runId: string): Identity => ({
      ...people.ci,
      preview,
      oidcRepoId: "42",
      oidcRunId: runId,
      oidcActor: "example",
      oidcEvent: "push",
      oidcOwner: "example",
      oidcRef: ref,
    });
    const setData = async (who: Identity) =>
      (await op(object, who, "card.set_data", { cardId: "worker", notes: who.oidcRef ?? "" })).status;
    // A feature branch is a preview, so it controls no card; main is the repo itself.
    expect(await setData(push("refs/heads/feature", true, "1"))).toBe(403);
    expect(await setData(push("refs/heads/main", false, "2"))).toBe(200);
    // The repo card trusts its release branches only: such a push acts as the repo, and a push to main is a preview.
    await inDb(object, (sql) =>
      putCard(
        sql,
        legacyCard({
          id: "repo-example-app",
          kind: "repo",
          placeId: null,
          roomId: "team",
          body: { repo: "example/app", repoId: "42", trustedRefs: ["refs/heads/release/*"] },
        }),
      ),
    );
    expect(await setData(push("refs/heads/release/2", true, "3"))).toBe(200);
    expect(await setData(push("refs/heads/main", false, "4"))).toBe(403);
    // A comment event is a preview on any ref.
    expect(await setData({ ...push("refs/heads/release/2", false, "5"), oidcEvent: "issue_comment" })).toBe(
      403,
    );
  });
});

describe("Web Push of failed jobs and offline machines (K-1907)", () => {
  const device = (id: string): PushDevice => ({
    id,
    endpoint: `https://push.example.com/${id}`,
    keys: { p256dh: "p-key", auth: "a-key" },
    label: null,
    createdAt: 1,
  });

  /**
   * `seed()` plus the machine `vps` in `team`, which the stranger views, and push devices: ana (an owner) has a phone
   * and a subscription that ended, and bob, the stranger and the agent (a token, no person) have one phone each.
   */
  async function seedPush() {
    const object = await seed();
    const jwk = await generateVapidJwk();
    await inDb(object, (sql) => {
      putMeta(sql, VAPID_META_KEY, jwk);
      putCard(sql, legacyCard({ id: "vps", kind: "place", placeId: null, roomId: "team", body: {} }));
      putWire(
        sql,
        wire("w-stranger", { targetKind: "card", targetId: "vps", who: "stranger", level: "view" }),
      );
      writeDevices(sql, "ana", [device("ana-phone"), device("ana-gone")]);
      for (const who of ["bob", "stranger", "agent"]) writeDevices(sql, who, [device(`${who}-phone`)]);
    });
    await runInDurableObject(stub(object), (_, state) => publishSeed(state));
    return object;
  }
  const mute = async (object: string, who: Who, kind: string, until: number | "forever" | null) => {
    const response = await request(object, who, "/api/notifications/mute", {
      method: "POST",
      body: JSON.stringify({ kind, until }),
    });
    expect(response.status).toBe(200);
  };
  /** The pushes since the last call, as `<device> <title>`, in order of the device. */
  const takePushes = (object: string) =>
    runInDurableObject(stub(object), (instance) =>
      instance.pushes
        .splice(0)
        .map(
          ({ endpoint, message }) => `${endpoint.split("/").at(-1)} ${(message as { title: string }).title}`,
        )
        .sort(),
    );
  const devicesOf = (object: string, who: string) =>
    inDb(object, (sql) => {
      const blob = getPluginKv(sql, "push", who);
      const list = blob === null ? [] : (JSON.parse(new TextDecoder().decode(blob)) as PushDevice[]);
      return list.map((each) => each.id);
    });

  it("pushes a failed job to the unmuted people who see it, and drops a device that is gone", async () => {
    const object = await seedPush();
    // The stranger sees jobs of the place `vps`, but snoozed them.
    await mute(object, "stranger", "job", Date.now() + HOUR);

    // A deploy that names a KV namespace with no storage fails inside its job. Only ana reaches the card `worker`.
    const failed = await op(object, "ana", "cf-app.deploy", {
      cardId: "worker",
      module: "export default {};",
      kv: ["CACHE"],
    });
    expect(failed.body.error?.code).toBe("invalid");
    const pushes = () => runInDurableObject(stub(object), (instance) => [...instance.pushes]);
    await until(async () => (await pushes()).length === 2);
    const jobId = await inDb(
      object,
      (sql) => sql.exec<{ id: string }>("SELECT id FROM jobs WHERE state = 'failed'").one().id,
    );
    // No summary: it can hold daemon output, and a push shows on a lock screen.
    const message = {
      id: `job:${jobId}`,
      tag: `job:${jobId}`,
      title: "deploy of worker failed",
      body: "",
      path: "/",
    };
    expect((await pushes()).toSorted((a, b) => a.endpoint.localeCompare(b.endpoint))).toEqual([
      { endpoint: "https://push.example.com/ana-gone", message },
      { endpoint: "https://push.example.com/ana-phone", message },
    ]);
    await until(async () => (await devicesOf(object, "ana")).length === 1);
    expect(await devicesOf(object, "ana")).toEqual(["ana-phone"]);
    await takePushes(object);

    // A job of `worker` on the place `vps`, as a daemon reports its end.
    const onPlace = async (id: string, state: Job["state"]) => {
      await runInDurableObject(stub(object), (instance, durable) => {
        putJob(durable.storage.sql, {
          id,
          placeId: "vps",
          cardId: "worker",
          kind: "deploy",
          caller: "ci",
          state,
          progress: null,
          summary: "secret daemon output",
          createdAt: Date.now(),
        });
        instance.publish([
          {
            event: {
              type: "job.updated",
              jobId: id,
              state,
              cardId: "worker",
              kind: "deploy",
              progress: null,
            },
            to: "all",
          },
        ]);
      });
    };
    await onPlace("j-snoozed", "failed");
    await until(async () => (await pushes()).length === 1);
    expect(await takePushes(object)).toEqual(["ana-phone deploy of worker failed"]);

    // Without the snooze, the stranger hears of it too, but reaches only the place, so never reads the card name.
    await mute(object, "stranger", "job", null);
    await onPlace("j-heard", "failed");
    await until(async () => (await pushes()).length === 2);
    expect(await takePushes(object)).toEqual([
      "ana-phone deploy of worker failed",
      "stranger-phone deploy failed",
    ]);

    // A job that ends well pushes nothing, and a mute holds for an owner too.
    await onPlace("j-fine", "succeeded");
    await mute(object, "ana", "job", "forever");
    await onPlace("j-muted", "failed");
    await until(async () => (await pushes()).length === 1);
    expect(await takePushes(object)).toEqual(["stranger-phone deploy failed"]);
    // bob reaches neither the card nor the place, and the agent is no person.
    expect(await devicesOf(object, "bob")).toEqual(["bob-phone"]);
    expect(await devicesOf(object, "agent")).toEqual(["agent-phone"]);
  });

  it("pushes the Job of an agent to the person who joined its machine, once, and names only what they see", async () => {
    const object = await seedPush();
    const joined = (joinedBy: string | null) =>
      inDb(object, (sql) =>
        putCard(
          sql,
          withCapability(getCard(sql, "vps")!, "place", {
            machine: { clientId: "vps.access", ...(joinedBy === null ? {} : { joinedBy }) },
          }),
        ),
      );
    await inDb(object, (sql) => {
      writeDevices(sql, "ana", [device("ana-phone")]);
      for (const [id, externalId] of [
        ["m-vps", "vps"],
        ["m-thread", "vps/t3:thread-1"],
      ] as const)
        putMember(sql, { id, kind: "leaf", verifier: "place", externalId, body: { name: id } });
    });
    /** The pushes of one Job of the card `worker` that asked for them and ended. */
    const ended = async (caller: string, state: Job["state"], more: Partial<Job> = {}) => {
      const jobId = crypto.randomUUID();
      const job = { id: jobId, placeId: "vps", cardId: "worker", kind: "exec.run", caller, state } as const;
      await runInDurableObject(stub(object), (instance, durable) => {
        const rest = { progress: null, summary: "make", createdAt: Date.now(), notify: true };
        putJob(durable.storage.sql, { ...job, ...rest, ...more });
        const event = { type: "job.updated", jobId, state, cardId: "worker", progress: null } as const;
        instance.publish([{ event: { ...event, kind: "exec.run" }, to: "all" }]);
        return instance.backgroundDone();
      });
      return takePushes(object);
    };

    // Nobody recorded joined the machine, and a repository has no person behind it.
    await joined(null);
    expect(await ended("m-thread", "succeeded")).toEqual([]);
    expect(await ended("repo:example/app", "succeeded")).toEqual([]);
    await joined("ana");
    expect(await ended("m-thread", "succeeded")).toEqual(["ana-phone make on worker ended"]);
    expect(await ended("m-vps", "lost")).toEqual(["ana-phone make on worker lost"]);
    // A person hears of their own Job on their own devices.
    expect(await ended("bob", "succeeded")).toEqual(["bob-phone make on worker ended"]);
    // A failure already reaches everybody who sees the card or the machine, so ana hears of it once.
    const seen = ["ana-phone exec.run of worker failed", "stranger-phone exec.run failed"];
    expect(await ended("m-thread", "failed")).toEqual(seen);

    // bob joined the machine and sees neither the card nor the machine: he learns only that a Job ended.
    await joined("bob");
    expect(await ended("m-thread", "succeeded")).toEqual(["bob-phone exec.run ended"]);
    expect(await ended("m-thread", "failed")).toEqual([
      "ana-phone exec.run of worker failed",
      "bob-phone exec.run failed",
      "stranger-phone exec.run failed",
    ]);
    // Without --notify, the failure of an agent stays with those who see it.
    expect(await ended("m-thread", "failed", { notify: false })).toEqual(seen);
    expect(await ended("m-thread", "lost", { notify: false, progress: { notify: "on-fail" } })).toEqual([
      "bob-phone exec.run lost",
    ]);
    await mute(object, "bob", "job", "forever");
    expect(await ended("m-thread", "succeeded")).toEqual([]);
    await mute(object, "bob", "job", null);
    // Only a person counts, and only while they are a Member. The device rows stay behind.
    await joined("agent");
    expect(await ended("m-thread", "succeeded")).toEqual([]);
    await joined("bob");
    await inDb(object, (sql) => sql.exec("DELETE FROM members WHERE id = 'bob'"));
    expect(await ended("m-thread", "succeeded")).toEqual([]);
  });

  it("pushes a machine that stays offline for the grace time, once per episode", async () => {
    const object = await seedPush();
    const GRACE = MACHINE_OFFLINE_GRACE_MS;
    const wentOffline = (at: number) =>
      runInDurableObject(stub(object), (instance) => instance.machineWentOffline("vps" as CardId, at));
    const alarmRuns = (at: number) =>
      runInDurableObject(stub(object), (instance) => instance.pushOfflineMachines(at));
    const waiting = () =>
      inDb(object, (sql) => JSON.parse(getMeta(sql, OFFLINE_SINCE_KEY) ?? "{}") as object);

    // The disconnect sets the alarm to the end of the grace time; before it, nothing goes out.
    const t0 = Date.now();
    await wentOffline(t0);
    await until(async () => (await alarmAt(object)) === t0 + GRACE);
    await alarmRuns(t0 + GRACE - 1);
    expect(await takePushes(object)).toEqual([]);

    // ana (an owner) and the stranger (who views `vps`) hear of it; bob and the agent do not.
    await alarmRuns(t0 + GRACE);
    const pushes = await runInDurableObject(stub(object), (instance) => [...instance.pushes]);
    expect(pushes.find((push) => push.endpoint.endsWith("/stranger-phone"))?.message).toEqual({
      id: "machine:vps",
      tag: "machine:vps",
      title: "vps is offline",
      body: "",
      path: "/",
    });
    expect(await takePushes(object)).toEqual([
      "ana-gone vps is offline",
      "ana-phone vps is offline",
      "stranger-phone vps is offline",
    ]);
    expect(await devicesOf(object, "ana")).toEqual(["ana-phone"]);

    // The machine is still offline: the same episode pushes nothing more.
    expect(await waiting()).toEqual({});
    await alarmRuns(t0 + 3 * GRACE);
    expect(await takePushes(object)).toEqual([]);

    // A new episode skips a snooze and a mute.
    await mute(object, "stranger", "machine", t0 + 6 * GRACE);
    await wentOffline(t0 + 4 * GRACE);
    await alarmRuns(t0 + 5 * GRACE);
    expect(await takePushes(object)).toEqual(["ana-phone vps is offline"]);
    await mute(object, "stranger", "machine", null);
    await mute(object, "ana", "machine", "forever");
    await wentOffline(t0 + 6 * GRACE);
    await alarmRuns(t0 + 7 * GRACE);
    expect(await takePushes(object)).toEqual(["stranger-phone vps is offline"]);

    // A daemon that drops again within the grace time starts the count again from its last disconnect.
    await wentOffline(t0 + 8 * GRACE);
    await wentOffline(t0 + 9 * GRACE - 1);
    await alarmRuns(t0 + 9 * GRACE);
    expect(await takePushes(object)).toEqual([]);
    await alarmRuns(t0 + 10 * GRACE - 1);
    expect(await takePushes(object)).toEqual(["stranger-phone vps is offline"]);

    // A machine that is online again at the end of the grace time pushes nothing, and its episode ends.
    await wentOffline(t0 + 11 * GRACE);
    await runInDurableObject(stub(object), (instance) => instance.online.add("vps"));
    await alarmRuns(t0 + 12 * GRACE);
    expect(await takePushes(object)).toEqual([]);
    expect(await waiting()).toEqual({});

    // A place card that went away pushes nothing.
    await runInDurableObject(stub(object), (instance) => instance.online.delete("vps"));
    await wentOffline(t0 + 13 * GRACE);
    await inDb(object, (sql) => sql.exec("DELETE FROM cards WHERE id = 'vps'"));
    await alarmRuns(t0 + 14 * GRACE);
    expect(await takePushes(object)).toEqual([]);
  });
});

/**
 * The Wire shapes of the live map after the owner put the Wires on the top Room: the Owner set holds `kitshn` in full
 * with a passkey, and the sets of the agents and the devices hold it with `ops: ["*"]`. The old admin card still
 * exists, with the full Wires that those sets held on it.
 */
describe("the top Room with the live Wire shapes", () => {
  const callers = {
    // A T3 agent: an attested sub-identity of a machine, in a group set inside the Agents set.
    t3agent: { verifier: "place", externalId: "mac/t3:thread-1" },
    // The machine itself: its daemon calls as the place leaf.
    Mac: { verifier: "place", externalId: "mac" },
    // The token of a paired phone.
    Phone: { verifier: "token", externalId: "phone.access" },
  } as const;
  const OLD_ADMIN = "kitshn-admin";
  const starSets = ["circle:agents", "circle:owner-devices-2", "circle:owner-devices-3"];

  async function seedLive() {
    const object = await seed();
    await inDb(object, (sql) => {
      putCard(sql, legacyCard({ id: "mac", kind: "place", placeId: null, roomId: "owner", body: {} }));
      putCard(sql, legacyCard({ id: "notes", kind: "file", placeId: null, roomId: "private", body: {} }));
      putCard(sql, legacyCard({ id: OLD_ADMIN, kind: "admin", placeId: null, roomId: "owner", body: {} }));
      putMember(sql, {
        id: "zoe",
        kind: "leaf",
        verifier: "person",
        externalId: "zoe@example.com",
        body: { name: "zoe" },
      });
      for (const [id, { verifier, externalId }] of Object.entries(callers))
        putMember(sql, { id, kind: "leaf", verifier, externalId, body: { name: id } });
      for (const id of ["circle:owner", "grp-t3", ...starSets])
        putMember(sql, { id, kind: "set", body: { name: id } });
      for (const [setId, memberId] of [
        ["circle:owner", "ana"],
        ["circle:owner", "zoe"],
        ["grp-t3", "t3agent"],
        ["circle:agents", "grp-t3"],
        ["circle:agents", "Mac"],
        ["circle:owner-devices-2", "Mac"],
        ["circle:owner-devices-3", "Phone"],
      ] as const)
        addMemberEdge(sql, setId, memberId);
      deleteWire(sql, "w-owner");
      putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID, who: "circle:owner", needsPasskey: true }));
      putWire(sql, wire("w-owner-room", { targetId: "owner", who: "circle:owner" }));
      for (const who of starSets) {
        putWire(sql, wire(`w-top-${who}`, { targetId: KITSHN_ROOM_ID, who, ops: ["*"] }));
        putWire(sql, wire(`w-old-${who}`, { targetKind: "card", targetId: OLD_ADMIN, who }));
      }
    });
    return object;
  }

  const names = Object.keys(callers) as (keyof typeof callers)[];
  const statusOf = async (object: string, who: Who, method: string, path: string) =>
    (await request(object, who, path, { method, ...(method === "GET" ? {} : { body: "{}" }) })).status;

  it("keeps each op of an agent, a machine and a device token, and opens no site to them", async () => {
    const object = await seedLive();
    // An Ask of someone else: the agent of `seed` asks ana before it changes `app`.
    const asked = await op(object, "agent", "card.set_data", { cardId: "app", notes: "x" });
    expect(asked.status).toBe(202);

    for (const [index, name] of names.entries()) {
      const who = callers[name];
      const run = async (opName: string, input: unknown) => {
        const { body } = await op(object, who, opName, input);
        expect(body.error, `${name} ${opName}`).toBeUndefined();
        return body.data ?? {};
      };
      // The reads of an owner: the whole map (a Private card and the old admin card too), the plugins, the system.
      const state = (await run("state.read", {})) as unknown as StateSummary;
      expect(state.admin).toBe(true);
      expect(state.cards.map((card) => card.id)).toEqual(
        expect.arrayContaining(["notes", OLD_ADMIN, "site"]),
      );
      await run("plugins.list", {});
      expect(await run("diagnostics.read", {})).toMatchObject({ scope: "system" });
      expect(await run("diagnostics.read", { cardId: "notes" })).toMatchObject({ scope: "card" });
      expect(await run("ask.read", { askId: asked.body.askId })).toMatchObject({ state: "pending" });
      expect(await statusOf(object, who, "GET", "/api/changes")).toBe(200);
      expect(await statusOf(object, who, "GET", "/api/machines")).toBe(200);
      expect(await statusOf(object, who, "POST", "/api/machines/join-token")).toBe(201);

      // Deploy: the app card of a deploy, and a preview of it.
      const ensured = await run("deploy.ensure_card", {
        key: "app",
        driver: "cf-worker",
        hostnames: [],
        cardId: "worker",
      });
      expect(ensured).toMatchObject({ cardId: "worker", created: false });
      await run("deploy.preview_ensure", {
        cardId: "worker",
        pr: 100 + index,
        hostname: `worker-pr-${100 + index}.example.com`,
      });

      // The kernel ops that named the admin card or Private before.
      const { cardId } = await run("card.create", {
        kind: "file",
        roomId: "private",
        placeId: null,
        body: {},
      });
      await run("card.move", { cardId, toRoomId: "lab" });
      await run("card.delete", { cardId });
      const { roomId } = await run("room.create", { name: `r${index}`, parentRoomId: null });
      const folder = await run("room.create", { name: `f${index}`, parentRoomId: roomId });
      await run("room.turn_into_room", { roomId: folder["roomId"] });
      await run("member.set", { memberId: null, name: `s${index}`, kind: "set", memberIds: [] });
      await run("pause.set", { paused: true });
      await run("pause.set", { paused: false });
    }

    // `ops: ["*"]` gives no full level: no Access entry, no grant row and no site for these leaves.
    await inDb(object, (sql) => {
      const graph = loadGraph(sql);
      for (const cardId of ["app", "notes", "site"] as CardId[]) {
        const allowed = compileAccess(graph, cardId, Date.now()).allow.map((entry) => entry.leafId);
        for (const name of names) expect(allowed, `${name} ${cardId}`).not.toContain(name);
        expect(allowed).toEqual(expect.arrayContaining(["ana", "zoe"]));
      }
    });
    // A person who holds nothing on the top Room still reads none of this.
    expect((await op(object, "bob", "plugins.list", {})).status).toBe(403);
    expect((await op(object, "bob", "ask.read", { askId: asked.body.askId })).status).toBe(404);
    expect(await statusOf(object, "bob", "GET", "/api/changes")).toBe(403);
  });

  it("loads a map that still holds the old admin card, and deletes the card with its Wires", async () => {
    const object = await seedLive();
    // `loadGraph` throws on a graph that does not validate.
    const graph = await inDb(object, (sql) => loadGraph(sql));
    expect(checkK105(graph, Date.now())).toMatchObject({ ok: true, owners: ["ana", "zoe"] });
    const before = (await (await request(object, "ana", "/api/state")).json()) as V3State;
    expect(before.cards.map((card) => card.id)).toContain(OLD_ADMIN);

    // The old card is a plain card now: a holder of `ops: ["*"]` deletes it, as the owner does in manual step 2.
    const deleted = await op(object, callers.Phone, "card.delete", { cardId: OLD_ADMIN });
    expect(deleted.body).toMatchObject({ ok: true });
    const after = await inDb(object, (sql) => loadGraph(sql));
    expect([...after.cards.keys()]).not.toContain(OLD_ADMIN);
    expect([...after.wires.values()].filter((each) => each.targetId === OLD_ADMIN)).toEqual([]);
    expect(checkK105(after, Date.now())).toMatchObject({ ok: true });
    for (const name of names)
      expect((await op(object, callers[name], "plugins.list", {})).body.ok, name).toBe(true);
    // K-105 still guards the top Room: the last full Wire of a person on it stays.
    const locked = await op(object, callers.Phone, "wire.delete", { wireId: "w-owner" });
    expect(locked.body.error?.code).toBe("k105");
  });
});

/** Approves an Ask once, as its approver. */
const approveOnce = (askId: string) => ({
  askId,
  answer: "approve",
  duration: "once",
  targetScope: "card",
  opScope: "op",
});

/** Trades a join code on `/join/exchange` and returns the new place card. */
async function joinWith(object: string, code: string) {
  const { x: publicKey } = await newMachineKey();
  const joined = await publicJoin(object, "/join/exchange", { code, publicKey });
  expect(joined.status).toBe(200);
  const placeId = (await openJoin(code, joined.body as { iv: string; sealed: string })).machineId;
  return (await inDb(object, (sql) => getCard(sql, placeId)))!;
}

describe("machine.join (an op on the Room of the new machine)", () => {
  it("lets a Member who controls a Room join a machine into it, and nowhere else", async () => {
    const object = await seed();
    const passkey = { passkeyRoute: true, passkeyApp: true };
    // bob controls lab only, behind a passkey.
    expect((await op(object, "bob", "machine.join", { roomId: "lab" })).body.error?.code).toBe("passkey");
    expect((await op(object, "bob", "machine.join", {}, passkey)).body.error?.code).toBe("refused");
    expect((await op(object, "bob", "machine.join", { roomId: "team" }, passkey)).body.error?.code).toBe(
      "refused",
    );
    expect((await op(object, "ana", "machine.join", { roomId: KITSHN_ROOM_ID })).body.error?.code).toBe(
      "invalid",
    );
    const minted = await op(object, "bob", "machine.join", { roomId: "lab", name: "pi" }, passkey);
    expect(minted.status).toBe(200);
    expect(minted.body.data).toMatchObject({ token: expect.stringMatching(/^kjt_/), roomId: "lab" });
    const place = await joinWith(object, String(minted.body.data?.token));
    expect(place).toMatchObject({
      name: "pi",
      roomId: "lab",
      capabilities: { place: { config: { machine: { joinedBy: "bob" } } } },
    });
    // The machine's own leaf gets no Wire: it reaches no more than before, and the Room's Wires reach its card.
    await inDb(object, (sql) => {
      const graph = loadGraph(sql);
      const leaf = findLeaf(graph, "place", place.id);
      expect([...graph.wires.values()].filter((each) => each.who === leaf)).toEqual([]);
    });
  });

  it("asks the approver of an asks Wire, and the approved re-send gets the code", async () => {
    const object = await seed();
    const asked = await op(object, "agent", "machine.join", { roomId: "team" });
    expect(asked.status).toBe(202);
    expect((await op(object, "ana", "ask.answer", approveOnce(asked.body.askId!))).body.ok).toBe(true);
    const minted = await op(object, "agent", "machine.join", { roomId: "team" });
    expect(minted.status).toBe(200);
    expect((await joinWith(object, String(minted.body.data?.token))).roomId).toBe("team");
  });

  it("keeps POST /api/machines/join-token as the same op, and waits for Resume", async () => {
    const object = await seed();
    const response = await request(object, "ana", "/api/machines/join-token", {
      method: "POST",
      body: JSON.stringify({ roomId: "team" }),
    });
    expect(response.status).toBe(201);
    const route = (await response.json()) as OpAnswer;
    expect((await joinWith(object, String(route.data?.token))).roomId).toBe("team");
    await op(object, "ana", "pause.set", { paused: true });
    expect((await op(object, "ana", "machine.join", { roomId: "team" })).body.error?.code).toBe("paused");
  });

  it("refuses a code whose maker lost the Room before the machine traded it", async () => {
    const object = await seed();
    const minted = await op(
      object,
      "bob",
      "machine.join",
      { roomId: "lab" },
      { passkeyRoute: true, passkeyApp: true },
    );
    await inDb(object, (sql) => deleteWire(sql, "w-lab"));
    const { x: publicKey } = await newMachineKey();
    const refused = await publicJoin(object, "/join/exchange", { code: minted.body.data?.token, publicKey });
    expect(refused.status).toBe(403);
    // No tunnel; the token made with the code goes with the next alarm.
    await until(async () =>
      (await account(object, (fake) => fake.calls)).includes(
        "DELETE /accounts/acct/access/service_tokens/st-1",
      ),
    );
    // The alarm also looks up the session relay token (a GET); only the join calls count here.
    expect(await account(object, (fake) => fake.calls.filter((call) => !call.startsWith("GET")))).toEqual([
      "POST /accounts/acct/access/service_tokens",
      "DELETE /accounts/acct/access/service_tokens/st-1",
    ]);
  });
});

describe("machine.join for everyone", () => {
  it("refuses everyone, even with a Wire on the Room", async () => {
    const object = await seed();
    await inDb(object, (sql) => putWire(sql, wire("w-everyone-team", { who: "everyone" })));
    const response = await worker.fetch(
      new Request("https://kit.example.com/public/op/machine.join", {
        method: "POST",
        headers: { [TEST_OBJECT_HEADER]: object },
        body: JSON.stringify({ roomId: "team" }),
      }),
      testEnv,
    );
    expect(response.status).toBe(403);
    expect(
      await inDb(object, (sql) => sql.exec("SELECT * FROM plugin_kv WHERE plugin_kind = 'join'").toArray()),
    ).toEqual([]);
  });
});

describe("room.create gives its creator the new top-level Room", () => {
  const wiresOn = (object: string, roomId: string) =>
    inDb(object, (sql) => [...loadGraph(sql).wires.values()].filter((each) => each.targetId === roomId));

  it("adds a control Wire for a creator without full control on kitshn, and Undo takes both back", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob-rooms", { targetId: KITSHN_ROOM_ID, who: "bob", ops: ["room.create"] })),
    );
    const created = await op(object, "bob", "room.create", { name: "Bob's", parentRoomId: null });
    expect(created.status).toBe(200);
    const roomId = String(created.body.data?.roomId);
    expect(await wiresOn(object, roomId)).toMatchObject([
      { who: "bob", level: "control", ops: null, needsPasskey: false, asks: null, endsAt: null },
    ]);
    // bob now sees and manages the Room that he made.
    const state = (await (await request(object, "bob", "/api/state")).json()) as V3State;
    expect(state.rooms.map((room) => room.id)).toContain(roomId);
    const undone = await op(object, "bob", "change.undo", { changeId: created.body.data?.changeId });
    expect(undone.status).toBe(200);
    await inDb(object, (sql) => {
      expect(getRoom(sql, roomId)).toBeNull();
      expect(checkK105(loadGraph(sql), Date.now()).ok).toBe(true);
    });
    expect(await wiresOn(object, roomId)).toEqual([]);
  });

  it('adds none for a creator that already runs every op on kitshn, timed or ops: ["*"]', async () => {
    const object = await seed();
    const endsAt = Date.now() + HOUR;
    await inDb(object, (sql) => {
      putWire(sql, wire("w-agent-all", { targetId: KITSHN_ROOM_ID, who: "agent", ops: ["*"] }));
      putWire(sql, wire("w-bob-timed", { targetId: KITSHN_ROOM_ID, who: "bob", endsAt }));
    });
    const byAgent = await op(object, "agent", "room.create", { name: "Agent's", parentRoomId: null });
    expect(byAgent.status).toBe(200);
    expect(await wiresOn(object, String(byAgent.body.data?.roomId))).toEqual([]);
    const byBob = await op(object, "bob", "room.create", { name: "Bob's", parentRoomId: null });
    expect(byBob.status).toBe(200);
    expect(await wiresOn(object, String(byBob.body.data?.roomId))).toEqual([]);
  });

  it("never gives a creator Wire that lasts longer or needs less login than the grant behind it", async () => {
    const object = await seed();
    const endsAt = Date.now() + HOUR;
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-bob-rooms", {
          targetId: KITSHN_ROOM_ID,
          who: "bob",
          ops: ["room.create"],
          needsPasskey: true,
          endsAt,
        }),
      ),
    );
    const created = await op(
      object,
      "bob",
      "room.create",
      { name: "Bob's", parentRoomId: null },
      {
        passkeyRoute: true,
        passkeyApp: true,
      },
    );
    expect(created.status).toBe(200);
    expect(await wiresOn(object, String(created.body.data?.roomId))).toMatchObject([
      { who: "bob", level: "control", ops: null, needsPasskey: true, endsAt },
    ]);
  });

  it("caps a creator Wire to one grant of the calling session when mixed grants exist", async () => {
    const object = await seed();
    const endsAt = Date.now() + HOUR;
    await inDb(object, (sql) => {
      putWire(
        sql,
        wire("w-bob-perm-pk", {
          targetId: KITSHN_ROOM_ID,
          who: "bob",
          ops: ["room.create"],
          needsPasskey: true,
          endsAt: null,
        }),
      );
      putWire(
        sql,
        wire("w-bob-timed-nopk", {
          targetId: KITSHN_ROOM_ID,
          who: "bob",
          ops: ["room.create"],
          needsPasskey: false,
          endsAt,
        }),
      );
    });
    // Without a passkey, only the timed no-passkey grant covers the call: never permanent + no-passkey.
    const noPk = await op(object, "bob", "room.create", { name: "Timed", parentRoomId: null });
    expect(noPk.status).toBe(200);
    expect(await wiresOn(object, String(noPk.body.data?.roomId))).toMatchObject([
      { who: "bob", level: "control", ops: null, needsPasskey: false, endsAt },
    ]);
    // With a passkey, the permanent passkey grant wins as a single grant (keeps needsPasskey: true).
    const withPk = await op(
      object,
      "bob",
      "room.create",
      { name: "Perm", parentRoomId: null },
      { passkeyRoute: true, passkeyApp: true },
    );
    expect(withPk.status).toBe(200);
    expect(await wiresOn(object, String(withPk.body.data?.roomId))).toMatchObject([
      { who: "bob", level: "control", ops: null, needsPasskey: true, endsAt: null },
    ]);
  });

  it("adds none for an owner or for a Folder", async () => {
    const object = await seed();
    const owned = await op(object, "ana", "room.create", { name: "Ana's", parentRoomId: null });
    expect(await wiresOn(object, String(owned.body.data?.roomId))).toEqual([]);
    const folder = await op(
      object,
      "bob",
      "room.create",
      { name: "Sub", parentRoomId: "lab" },
      {
        passkeyRoute: true,
        passkeyApp: true,
      },
    );
    expect(folder.status).toBe(200);
    expect(await wiresOn(object, String(folder.body.data?.roomId))).toEqual([]);
  });

  const newRoom = (name: string) => ({ name, parentRoomId: null });
  /** `who` may do `ops` on kitshn, and `asks` answers for it. */
  const mayAsk = (id: string, who: string, asks: string | null, fields: Partial<Wire> = {}) =>
    wire(id, { targetId: KITSHN_ROOM_ID, who, ops: ["room.create"], asks, ...fields });
  const withWires = async (...wires: Wire[]) => {
    const object = await seed();
    await inDb(object, (sql) => wires.forEach((each) => putWire(sql, each)));
    return object;
  };
  const effectsOf = async (object: string, approver: Who, askId: string) => {
    const { data } = (await op(object, approver, "ask.read", { askId })).body;
    // The right to ask is no access, so the approval page shows no "Access forever" for it.
    expect(data?.decision).toMatchObject({ access: "none", undo: "history" });
    return data?.effects as string[];
  };
  const LONGER =
    "If you approve for longer than once, the creator controls the Rooms that it makes in that time without asking.";
  const passkey = { passkeyRoute: true, passkeyApp: true };

  /** `who` asks for a Room, `approver` approves it once and `who` makes it. */
  async function askAndCreate(
    object: string,
    who: Who,
    approver: Who,
    name: string,
    route: { passkeyRoute?: boolean; passkeyApp?: boolean } = {},
  ) {
    const asked = await op(object, who, "room.create", newRoom(name), route);
    expect(asked.status).toBe(202);
    const askId = asked.body.askId!;
    const effects = await effectsOf(object, approver, askId);
    expect((await op(object, approver, "ask.answer", approveOnce(askId))).body.ok).toBe(true);
    const created = await op(object, who, "room.create", newRoom(name), route);
    expect(created.status).toBe(200);
    const roomId = String(created.body.data?.roomId);
    return { askId, effects, roomId, wires: await wiresOn(object, roomId) };
  }

  it("lets a creator that must ask also ask in the new Room, and grants nothing on kitshn", async () => {
    const object = await withWires(mayAsk("w-agent-rooms", "agent", "ana"));
    const { askId, effects, roomId, wires } = await askAndCreate(object, "agent", "ana", "Agent's");
    expect(effects).toEqual([
      "The creator can ask to do anything in the new Room, permanently. Each request needs an approval from ana.",
      LONGER,
    ]);
    expect(wires).toMatchObject([
      { who: "agent", level: "control", ops: null, needsPasskey: false, asks: "ana", endsAt: null },
    ]);
    expect((await wiresOn(object, KITSHN_ROOM_ID)).map((each) => each.id).sort()).toEqual([
      "w-agent-rooms",
      "w-owner",
    ]);
    // The agent sees its Room, and each change there asks ana again.
    const state = (await op(object, "agent", "state.read", {})).body.data as unknown as StateSummary;
    expect(state.rooms.map((room) => room.id)).toContain(roomId);
    for (const name of ["First", "Second"]) {
      const rename = { roomId, name };
      const asked = await op(object, "agent", "room.rename", rename);
      expect(asked.status).toBe(202);
      expect((await op(object, "ana", "ask.answer", approveOnce(asked.body.askId!))).body.ok).toBe(true);
      expect((await op(object, "agent", "room.rename", rename)).status).toBe(200);
    }
    const share = {
      wireId: null,
      targetKind: "room",
      targetId: roomId,
      who: "bob",
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    };
    expect((await op(object, "agent", "wire.set", share)).status).toBe(202);
    // Withdrawing the approval takes the right to ask away.
    expect((await op(object, "ana", "ask.read", { askId })).body.data?.grants).toMatchObject({
      active: wires.map((each) => each.id),
    });
    expect((await op(object, "ana", "ask.answer", { askId, answer: "revoke" })).body.ok).toBe(true);
    expect(await wiresOn(object, roomId)).toEqual([]);
  });

  it("takes the approver, the passkey and the end from the one grant of who approved", async () => {
    const endsAt = Date.now() + HOUR;
    const object = await withWires(
      wire("w-stranger", { targetId: KITSHN_ROOM_ID, who: "stranger" }),
      // The Ask goes to ana. The grant that asks stranger lasts longer and needs no passkey, but ana did not get it.
      mayAsk("w-1", "bob", "ana", { needsPasskey: true, endsAt }),
      mayAsk("w-2", "bob", "stranger"),
    );
    const asked = await op(object, "bob", "room.create", newRoom("Bob's"), passkey);
    expect(asked.status).toBe(202);
    expect((await op(object, "ana", "ask.read", { askId: asked.body.askId })).body.data?.effects).toContain(
      `The creator can ask to do anything in the new Room until ${new Date(endsAt).toISOString()}. Each request needs a passkey and an approval from ana.`,
    );
    expect((await op(object, "ana", "ask.answer", approveOnce(asked.body.askId!))).body.ok).toBe(true);
    const created = await op(object, "bob", "room.create", newRoom("Bob's"), passkey);
    expect(created.status).toBe(200);
    expect(await wiresOn(object, String(created.body.data?.roomId))).toMatchObject([
      { who: "bob", level: "control", ops: null, needsPasskey: true, asks: "ana", endsAt },
    ]);
  });

  it("lets a grant that asks nobody win over a longer one that asks", async () => {
    const endsAt = Date.now() + HOUR;
    const object = await withWires(
      mayAsk("w-1", "agent", "ana"),
      mayAsk("w-2", "agent", null, { endsAt }),
      mayAsk("w-3", "ci", null),
    );
    for (const [who, end] of [
      ["agent", endsAt],
      ["ci", null],
    ] as const) {
      const created = await op(object, who, "room.create", newRoom(who));
      expect(created.status).toBe(200);
      expect(await wiresOn(object, String(created.body.data?.roomId))).toMatchObject([
        { who, level: "control", ops: null, needsPasskey: false, asks: null, endsAt: end },
      ]);
    }
  });

  it("adds none for a creator that can already ask the same approver for everything there", async () => {
    const object = await withWires(mayAsk("w-1", "agent", "ana", { ops: ["*"] }));
    const { effects, roomId, wires } = await askAndCreate(object, "agent", "ana", "Agent's");
    expect(wires).toEqual([]);
    expect(effects).toEqual([LONGER]);
    expect((await op(object, "agent", "room.rename", { roomId, name: "Renamed" })).status).toBe(202);
  });

  it.each([
    ["ends sooner", { endsAt: Date.now() + HOUR }],
    ["asks somebody else", { asks: "stranger" }],
    ["needs a passkey", { needsPasskey: true }],
    ["asks nobody but needs a passkey", { asks: null, needsPasskey: true }],
  ] as const)("adds one when the access to everything there %s", async (_, fields) => {
    const object = await withWires(
      wire("w-stranger", { targetId: KITSHN_ROOM_ID, who: "stranger" }),
      mayAsk("w-1", "bob", "ana"),
      mayAsk("w-2", "bob", "ana", { ops: ["*"], ...fields }),
    );
    const { wires } = await askAndCreate(object, "bob", "ana", "Bob's");
    expect(wires).toMatchObject([{ who: "bob", needsPasskey: false, asks: "ana", endsAt: null }]);
  });

  it.each([
    ["with a passkey after a request without one", {}, passkey, "ana", false],
    ["without a passkey after a request with one", passkey, {}, "ana", true],
    ["without a passkey, which could only ask somebody else", passkey, {}, "stranger", true],
  ] as const)(
    "gives the access that the approver read about, also %s",
    async (_, first, then, other, key) => {
      const endsAt = Date.now() + HOUR;
      const object = await withWires(
        wire("w-stranger", { targetId: KITSHN_ROOM_ID, who: "stranger" }),
        mayAsk("w-1", "bob", "ana", { needsPasskey: true }),
        mayAsk("w-2", "bob", other, { endsAt }),
      );
      const asked = await op(object, "bob", "room.create", newRoom("Bob's"), first);
      const [effect] = await effectsOf(object, "ana", asked.body.askId!);
      expect(effect).toContain(
        key ? "permanently. Each request needs a passkey" : new Date(endsAt).toISOString(),
      );
      expect((await op(object, "ana", "ask.answer", approveOnce(asked.body.askId!))).body.ok).toBe(true);
      const created = await op(object, "bob", "room.create", newRoom("Bob's"), then);
      expect(await wiresOn(object, String(created.body.data?.roomId))).toMatchObject([
        { who: "bob", needsPasskey: key, asks: "ana", endsAt: key ? null : endsAt },
      ]);
    },
  );

  it("asks again when the creator lost the right that the approver read about", async () => {
    const endsAt = Date.now() + HOUR;
    const object = await withWires(mayAsk("w-1", "agent", "ana"), mayAsk("w-2", "agent", "ana", { endsAt }));
    const asked = await op(object, "agent", "room.create", newRoom("Agent's"));
    expect((await effectsOf(object, "ana", asked.body.askId!))[0]).toContain("permanently");
    expect((await op(object, "ana", "ask.answer", approveOnce(asked.body.askId!))).body.ok).toBe(true);
    expect((await op(object, "ana", "wire.delete", { wireId: "w-1" })).body.ok).toBe(true);
    // The other grant still lets the agent ask, but not for a Wire without an end.
    const again = await op(object, "agent", "room.create", newRoom("Agent's"));
    expect(again.status).toBe(202);
    expect((await effectsOf(object, "ana", again.body.askId!))[0]).toContain(new Date(endsAt).toISOString());
  });

  it("asks again when somebody leaves the group that approves", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putMember(sql, { id: "approvers", kind: "set", body: { name: "approvers" } });
      for (const id of ["ana", "bob"]) addMemberEdge(sql, "approvers", id);
      for (const each of [mayAsk("w-1", "agent", "approvers"), mayAsk("w-2", "bob", null)])
        putWire(sql, each);
    });
    const asked = await op(object, "agent", "room.create", newRoom("Agent's"));
    // ana controls every Room, so the request says nothing about an approver without control.
    expect(await effectsOf(object, "bob", asked.body.askId!)).toHaveLength(2);
    expect((await op(object, "bob", "ask.answer", approveOnce(asked.body.askId!))).body.ok).toBe(true);
    await inDb(object, (sql) => sql.exec("DELETE FROM member_edges WHERE member_id = 'ana'"));
    const again = await op(object, "agent", "room.create", newRoom("Agent's"));
    expect(again.status).toBe(202);
    expect(await effectsOf(object, "bob", again.body.askId!)).toHaveLength(3);
  });

  it("keeps the passkey on a longer approval, whatever a grant says that asks somebody else", async () => {
    const object = await withWires(
      wire("w-stranger", { targetId: KITSHN_ROOM_ID, who: "stranger" }),
      mayAsk("w-1", "bob", "ana", { needsPasskey: true }),
      mayAsk("w-2", "bob", "stranger"),
    );
    const asked = await op(object, "bob", "room.create", newRoom("Bob's"), passkey);
    const answer = { ...approveOnce(asked.body.askId!), targetScope: "room", duration: "1h" };
    expect((await op(object, "ana", "ask.answer", answer)).body.ok).toBe(true);
    expect(
      (await wiresOn(object, KITSHN_ROOM_ID)).find((each) => each.asks === null && each.who === "bob"),
    ).toMatchObject({ ops: ["room.create"], needsPasskey: true });
  });

  it("gives control without asking in the Rooms made on a longer approval, until it ends", async () => {
    const object = await withWires(mayAsk("w-1", "agent", "ana"));
    const asked = await op(object, "agent", "room.create", newRoom("Agent's"));
    const askId = asked.body.askId!;
    expect(await effectsOf(object, "ana", askId)).toContain(LONGER);
    const answer = { ...approveOnce(askId), targetScope: "room", duration: "1h" };
    expect((await op(object, "ana", "ask.answer", answer)).body.ok).toBe(true);
    const granted = (await wiresOn(object, KITSHN_ROOM_ID)).find(
      (each) => each.who === "agent" && each.asks === null,
    );
    const created = await op(object, "agent", "room.create", newRoom("Agent's"));
    expect(granted?.endsAt).toEqual(expect.any(Number));
    expect(await wiresOn(object, String(created.body.data?.roomId))).toMatchObject([
      { who: "agent", asks: null, endsAt: granted?.endsAt },
    ]);
  });

  it("says when the approver cannot decide everything in the new Room, and an owner can fix it", async () => {
    // bob may create Rooms and approve that, and holds nothing else on kitshn.
    const object = await withWires(mayAsk("w-1", "agent", "bob"), mayAsk("w-2", "bob", null));
    // Only who holds all of a call reads its effects, and bob does.
    const { effects, roomId, wires } = await askAndCreate(object, "agent", "bob", "Agent's");
    expect(effects).toContain(
      "bob does not control the new Room and can approve only what their own access allows. An owner can change this on the map.",
    );
    // As after a `wire.set` with this approver: the request reaches bob, who cannot approve it.
    expect(wires).toMatchObject([{ who: "agent", asks: "bob" }]);
    const rename = { roomId, name: "Renamed" };
    const asked = await op(object, "agent", "room.rename", rename);
    expect(asked.status).toBe(202);
    const answer = () => op(object, "bob", "ask.answer", approveOnce(asked.body.askId!));
    expect((await answer()).body.error?.message).toContain("approver-lacks-level");
    // An owner cannot delete bob while the Room asks bob, and can give the Room another approver.
    const deleted = await op(object, "ana", "member.delete", { memberId: "bob" });
    expect(deleted.body.error?.message).toContain(String(wires[0]!.id));
    const { id: wireId, ...fields } = wires[0]!;
    const changed = await op(object, "ana", "wire.set", { ...fields, wireId, asks: "ana" });
    expect(changed.body.ok).toBe(true);
    const again = await op(object, "agent", "room.rename", rename);
    expect(again.status).toBe(202);
    expect((await op(object, "ana", "ask.answer", approveOnce(again.body.askId!))).body.ok).toBe(true);
    expect((await op(object, "agent", "room.rename", rename)).status).toBe(200);
  });

  it("keeps the Wires of the Rooms that exist", async () => {
    const before = wire("w-old", { targetId: "lab", who: "agent" });
    const object = await withWires(before, mayAsk("w-1", "agent", "ana"));
    await askAndCreate(object, "agent", "ana", "Agent's");
    expect((await wiresOn(object, "lab")).find((each) => each.id === "w-old")).toMatchObject(before);
    expect((await op(object, "agent", "room.rename", { roomId: "lab", name: "Mine" })).status).toBe(200);
  });
});

describe("zone cards", () => {
  const ZONE = "zone-example_com";
  const withZones = (object: string, zones: readonly string[]) =>
    runInDurableObject(stub(object), (instance, state) => {
      instance.zoneNames = zones;
      syncZoneCards(state.storage.sql, zones);
    });

  it("makes one card per zone in Private, and never moves it back", async () => {
    const object = await seed();
    await withZones(object, ["example.com", "Other.org"]);
    expect(await inDb(object, (sql) => getCard(sql, ZONE))).toMatchObject({
      name: "example.com",
      roomId: PRIVATE_ROOM_ID,
      capabilities: { zone: {} },
    });
    expect(await inDb(object, (sql) => getCard(sql, "zone-other_org"))).not.toBeNull();
    expect((await op(object, "ana", "card.move", { cardId: ZONE, toRoomId: "team" })).status).toBe(200);
    await withZones(object, ["example.com"]);
    expect((await inDb(object, (sql) => getCard(sql, ZONE)))?.roomId).toBe("team");
    // A configured zone keeps its card; one that left the settings goes like any card.
    expect((await op(object, "ana", "card.delete", { cardId: ZONE })).body.error?.code).toBe("invalid");
    expect((await op(object, "ana", "card.delete", { cardId: "zone-other_org" })).status).toBe(200);
    expect(
      (await op(object, "ana", "card.create", { kind: "zone", roomId: "team", placeId: null, body: {} })).body
        .error?.code,
    ).toBe("invalid");
  });

  it("needs use on the zone card for a new hostname, never for one that the card holds", async () => {
    const object = await seed();
    await withZones(object, ["example.com"]);
    // ci controls team, and the file app holds app.example.com.
    expect((await setConfig(object, "ci", "app", { hostname: "app.example.com" })).status).toBe(200);
    const fresh = await setConfig(object, "ci", "app", { hostname: "new.example.com" });
    expect(fresh.status).toBe(403);
    expect(fresh.body.error?.message).toContain(ZONE);
    // Hostnames outside every zone card stay as they were.
    expect((await setConfig(object, "ci", "app", { address: "app.elsewhere.net" })).status).toBe(200);
    // An owner holds control on every zone card through kitshn.
    expect((await setConfig(object, "ana", "site", { hostname: "site.example.com" })).status).toBe(200);
    await inDb(object, (sql) =>
      putWire(sql, wire("w-ci-zone", { targetKind: "card", targetId: ZONE, who: "ci", level: "use" })),
    );
    expect((await setConfig(object, "ci", "app", { hostname: "new.example.com" })).status).toBe(200);
    expect(
      (
        await op(object, "ci", "card.create", {
          kind: "file",
          roomId: "team",
          placeId: null,
          body: { hostname: "two.example.com" },
        })
      ).status,
    ).toBe(200);
  });

  it("writes no preview link from card ops, and a preview's app counts only for a controller of it", async () => {
    const object = await seed();
    await withZones(object, ["example.com"]);
    // Only the deploy ops link a preview to its app: a card op has no field for it.
    const made = await op(object, "ci", "card.create", {
      name: "made",
      roomId: "team",
      placeId: null,
      capabilities: { workload: { driver: "site" } },
      links: [{ relation: "preview_of", target: "site" }],
    });
    const madeId = String(made.body.data?.cardId);
    expect((await inDb(object, (sql) => getCard(sql, madeId)))?.links).toEqual([]);
    expect((await setConfig(object, "ana", "site", { hostname: "site.example.com" })).status).toBe(200);
    const claim = (previewOf: string) =>
      inDb(object, (sql) => {
        const graph = loadGraph(sql);
        return zoneClaimRefusal(
          graph,
          claimedHostnames(sql, graph),
          [{ memberId: "ci" as MemberId, passkey: false }],
          { cardId: "worker" as CardId, hostnames: ["worker.example.com"], previewOf: previewOf as CardId },
          "cf-app.deploy",
          Date.now(),
        );
      });
    // ci controls no card in lab, so site's zone gives it nothing; it controls app, which holds app.example.com.
    expect(await claim("site")).toContain(ZONE);
    expect(await claim("app")).toBeNull();
  });

  it("lets a machine claim through its joiner's passkey Wire, or through a Wire of its own", async () => {
    const object = await seed();
    await withZones(object, ["example.com"]);
    await inDb(object, (sql) =>
      putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID, needsPasskey: true })),
    );
    const passkey = { passkeyRoute: true, passkeyApp: true };
    const place = await joinWith(
      object,
      String((await op(object, "ana", "machine.join", {}, passkey)).body.data?.token),
    );
    const refusal = () =>
      inDb(object, (sql) => {
        const graph = loadGraph(sql);
        return machineZoneRefusal(
          graph,
          claimedHostnames(sql, graph),
          place.id as CardId,
          { cardId: place.id as CardId, hostnames: ["t3.example.com"] },
          "zone.expose",
          Date.now(),
        );
      });
    expect(await refusal()).toBeNull();
    // The joiner leaves: the machine claims nothing until an owner wires it to the zone card.
    await inDb(object, (sql) => {
      const card = getCard(sql, place.id)!;
      const config = card.capabilities.place!.config as { machine: { [key: string]: Json } };
      putCard(sql, {
        ...card,
        capabilities: {
          place: {
            ...card.capabilities.place!,
            config: { ...config, machine: { ...config.machine, joinedBy: "gone" } },
          },
        },
      });
    });
    expect(await refusal()).toContain(ZONE);
    const leaf = await inDb(object, (sql) => findLeaf(loadGraph(sql), "place", place.id));
    await inDb(object, (sql) =>
      putWire(sql, wire("w-machine-zone", { targetKind: "card", targetId: ZONE, who: leaf!, level: "use" })),
    );
    expect(await refusal()).toBeNull();
  });

  it("does not let a machine joined without a passkey satisfy a passkey-gated zone Wire", async () => {
    const object = await seed();
    await withZones(object, ["example.com"]);
    await inDb(object, (sql) => {
      putWire(
        sql,
        wire("w-bob-team", { targetId: "team", who: "bob", level: "control", needsPasskey: false }),
      );
      putWire(
        sql,
        wire("w-bob-zone-pk", {
          targetKind: "card",
          targetId: ZONE,
          who: "bob",
          level: "use",
          needsPasskey: true,
        }),
      );
    });
    const noPasskeyPlace = await joinWith(
      object,
      String((await op(object, "bob", "machine.join", { roomId: "team" })).body.data?.token),
    );
    const passkeyPlace = await joinWith(
      object,
      String(
        (
          await op(
            object,
            "bob",
            "machine.join",
            { roomId: "team" },
            { passkeyRoute: true, passkeyApp: true },
          )
        ).body.data?.token,
      ),
    );
    const refusal = (placeId: string) =>
      inDb(object, (sql) => {
        const graph = loadGraph(sql);
        return machineZoneRefusal(
          graph,
          claimedHostnames(sql, graph),
          placeId as CardId,
          { cardId: placeId as CardId, hostnames: ["t3.example.com"] },
          "zone.expose",
          Date.now(),
        );
      });
    expect(await refusal(noPasskeyPlace.id)).toContain(ZONE);
    expect(await refusal(passkeyPlace.id)).toBeNull();
  });

  it("lets a machine claim a new hostname only as far as the Member that joined it may", async () => {
    const object = await seed();
    await withZones(object, ["example.com"]);
    const passkey = { passkeyRoute: true, passkeyApp: true };
    const byBob = await joinWith(
      object,
      String((await op(object, "bob", "machine.join", { roomId: "lab" }, passkey)).body.data?.token),
    );
    const byAna = await joinWith(
      object,
      String((await op(object, "ana", "machine.join", {})).body.data?.token),
    );
    const refusal = (placeId: string, cardId: string, hostname: string) =>
      inDb(object, (sql) => {
        const graph = loadGraph(sql);
        return machineZoneRefusal(
          graph,
          claimedHostnames(sql, graph),
          placeId as CardId,
          { cardId: cardId as CardId, hostnames: [hostname] },
          "zone.expose",
          Date.now(),
        );
      });
    expect(await refusal(byBob.id, byBob.id, "t3.example.com")).toContain(ZONE);
    expect(await refusal(byAna.id, byAna.id, "t3.example.com")).toBeNull();
    // A hostname that the card holds stays free.
    expect(await refusal(byBob.id, "app", "app.example.com")).toBeNull();
    // A machine that joined before joins recorded their maker claims as before.
    await inDb(object, (sql) => {
      const card = getCard(sql, byBob.id)!;
      const config = card.capabilities.place!.config as { machine: { [key: string]: Json } };
      const { joinedBy: _, ...machine } = config.machine;
      putCard(sql, {
        ...card,
        capabilities: { place: { ...card.capabilities.place!, config: { ...config, machine } } },
      });
    });
    expect(await refusal(byBob.id, byBob.id, "t3.example.com")).toBeNull();
  });
});

describe("clipboard", () => {
  it("refuses a pull request run, even on its own principal slot", async () => {
    const object = await seed();
    const pr = { ...people.ci, preview: true, oidcPr: 42 };
    const write = await op(object, pr, "clipboard.write", { text: "from a pull request" });
    expect([write.status, write.body.error?.code]).toEqual([403, "refused"]);
    const read = await op(object, pr, "clipboard.read", {});
    expect([read.status, read.body.error?.code]).toEqual([403, "refused"]);
    // The same repo outside a pull request has a clipboard of its own.
    expect((await op(object, "ci", "clipboard.write", { text: "main" })).body.ok).toBe(true);
  });
});

describe("events, subscriptions and deliveries (event ops)", () => {
  const mac = { verifier: "place", externalId: "mac" };
  const submission = (
    siteId: string,
    rowId: string,
    cause: { deliveryId: string; depth: number } | null = null,
  ) => ({
    id: crypto.randomUUID(),
    time: Date.now(),
    siteId,
    collection: "orders",
    rowId,
    cause,
  });

  /** `seed()` plus the machine mac in team, with its place leaf, and a Compose card svc on it. */
  async function seedEvents() {
    const object = await seed();
    await inDb(object, (sql) => {
      putCard(
        sql,
        legacyCard({ id: "mac", kind: "place", placeId: null, roomId: "team", body: { name: "mac" } }),
      );
      putMember(sql, {
        id: "leaf-mac",
        kind: "leaf",
        verifier: "place",
        externalId: "mac",
        body: { name: "mac" },
      });
      putCard(sql, legacyCard({ id: "svc", kind: "compose-app", placeId: "mac", roomId: "team", body: {} }));
    });
    return object;
  }
  const crashed = {
    on: "service.crashed",
    where: { subject: "svc" },
    runOn: "mac",
    handler: { kind: "command", run: "restart-and-tell" },
    catchUp: true,
  };

  it("subscribes under event:<type> and exec.run, fans out on a machine's publish, and runs a fenced lease", async () => {
    const object = await seedEvents();
    // bob holds nothing on team; an op namespace never grants an event.
    expect((await op(object, "bob", "subscriptions.create", crashed)).body.error?.code).toBe("refused");
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob-ops", { who: "bob", level: "view", ops: ["service.*", "exec.run"] })),
    );
    expect((await op(object, "bob", "subscriptions.create", crashed)).body.error?.code).toBe("refused");
    expect(
      (await op(object, "ana", "subscriptions.create", { ...crashed, runOn: undefined })).body.error?.code,
    ).toBe("invalid");
    const created = await op(object, "ana", "subscriptions.create", crashed);
    expect(created.body.ok).toBe(true);

    const publish = {
      type: "service.crashed",
      subject: "svc",
      id: "boot-1-7",
      data: { exitCode: 137, restarts: 2 },
    };
    // Only the machine that runs the card publishes its machine events; kitshn publishes the rest itself.
    expect((await op(object, "ana", "events.publish", publish)).body.error?.code).toBe("refused");
    expect(
      (await op(object, mac, "events.publish", { ...publish, type: "job.ended", data: {} })).body.error?.code,
    ).toBe("refused");
    expect(
      (await op(object, mac, "events.publish", { ...publish, data: { exitCode: "x" } })).body.error?.code,
    ).toBe("invalid");
    expect((await op(object, mac, "events.publish", publish)).body.data).toEqual({
      id: "boot-1-7",
      deliveries: 1,
      skipped: 0,
    });
    expect((await op(object, mac, "events.publish", publish)).body.data).toMatchObject({ deliveries: 0 });

    // A Pause halts dispatch and keeps the delivery.
    await inDb(object, (sql) => putMeta(sql, "pause_mode", "pause"));
    expect((await op(object, mac, "deliveries.claim", {})).body.data).toEqual({ delivery: null });
    expect((await op(object, "ana", "subscriptions.create", crashed)).body.error?.code).toBe("paused");
    await inDb(object, (sql) => putMeta(sql, "pause_mode", "off"));

    expect((await op(object, "ana", "deliveries.claim", {})).body.error?.code).toBe("refused");
    const claimed = (await op(object, mac, "deliveries.claim", {})).body.data?.["delivery"] as {
      deliveryId: string;
      attempt: number;
      event: { source: string; depth: number };
      handler: unknown;
    };
    expect(claimed).toMatchObject({
      attempt: 1,
      event: { source: "place:mac", depth: 0 },
      handler: { kind: "command", run: "restart-and-tell" },
    });
    const lease = { deliveryId: claimed.deliveryId, attempt: 1 };
    expect((await op(object, mac, "deliveries.heartbeat", lease)).body.data).toEqual({
      status: "ok",
      remainingMs: expect.any(Number),
    });
    expect(
      (await op(object, mac, "deliveries.complete", { ...lease, attempt: 2, outcome: { _tag: "ack" } })).body
        .data,
    ).toEqual({ status: "fenced" });
    expect(
      (await op(object, mac, "deliveries.complete", { ...lease, outcome: { _tag: "ack" } })).body.data,
    ).toEqual({
      status: "ok",
    });
    const listed = await op(object, "ana", "deliveries.list", {});
    const deliveries = (listed.body.data?.["deliveries"] ?? []) as { state: string }[];
    expect(deliveries.map((each) => each.state)).toEqual(["succeeded"]);
    expect((await op(object, "bob", "deliveries.list", {})).body.data).toEqual({ deliveries: [] });
    // Who controls the app and not its machine reads the delivery without the machine.
    await inDb(object, (sql) =>
      putWire(sql, wire("w-agent-svc", { targetKind: "card", targetId: "svc", who: "agent" })),
    );
    await inDb(object, (sql) => deleteWire(sql, "w-agent"));
    const theirs = (await op(object, "agent", "deliveries.list", {})).body.data?.["deliveries"];
    expect(theirs).toMatchObject([
      {
        placeId: HIDDEN_PLACE_ID,
        executions: [{ owner: HIDDEN_PLACE_ID }],
        event: { source: `place:${HIDDEN_PLACE_ID}` },
      },
    ]);
    expect(JSON.stringify(theirs)).not.toMatch(/\bmac\b/);
    // bob cannot even see it, and a delivery that succeeded runs no more.
    expect(
      (await op(object, "bob", "deliveries.replay", { deliveryId: claimed.deliveryId })).body.error?.code,
    ).toBe("not-found");
    expect(
      (await op(object, "ana", "deliveries.replay", { deliveryId: claimed.deliveryId })).body.error?.code,
    ).toBe("invalid");
  });

  it("records each subscription change in History, refuses a forbidden op handler, a new event or subject, and the 101st", async () => {
    const object = await seedEvents();
    const created = await op(object, "ana", "subscriptions.create", crashed);
    const subscriptionId = created.body.data?.["subscriptionId"] as string;
    const summaries = () =>
      inDb(object, (sql) => store.recentChanges(sql, 5).map((change) => change.summary));
    expect((await summaries())[0]).toBe(`subscriptions.create ${subscriptionId} service.crashed card:svc`);
    expect(
      (
        await op(object, "ana", "subscriptions.update", {
          subscriptionId,
          spec: { ...crashed, on: "job.ended" },
        })
      ).body.error?.code,
    ).toBe("invalid");
    expect(
      (
        await op(object, "ana", "subscriptions.update", {
          subscriptionId,
          spec: { ...crashed, handler: { kind: "command", run: "other" } },
        })
      ).body.ok,
    ).toBe(true);
    expect((await summaries())[0]).toContain("subscriptions.update");
    const opHandler = {
      ...crashed,
      runOn: undefined,
      catchUp: undefined,
      handler: { kind: "op", op: "card.set_data", input: {} },
    };
    const refusedOp = await op(object, "ana", "subscriptions.create", opHandler);
    expect([refusedOp.body.error?.code, refusedOp.body.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("An op handler may not run card.set_data"),
    ]);
    // A fresh object reads the subscriptions that its SQLite holds, as a restarted Durable Object does.
    const fresh = await seedEvents();
    await runInDurableObject(stub(fresh), (_, state) => {
      const engine = new EventEngine(state.storage);
      for (let each = 0; each < MAX_SUBSCRIPTIONS_PER_MEMBER; each += 1)
        engine.putSubscription(`s${each}`, "ana" as MemberId, crashed as never, Date.now(), Date.now());
    });
    const full = await op(fresh, "ana", "subscriptions.create", crashed);
    expect([full.body.error?.code, full.body.error?.message]).toEqual([
      "refused",
      expect.stringContaining(`at most ${MAX_SUBSCRIPTIONS_PER_MEMBER} subscriptions`),
    ]);
    expect((await op(object, "ana", "subscriptions.delete", { subscriptionId })).body.ok).toBe(true);
    expect((await summaries())[0]).toContain("subscriptions.delete");
  });

  it("shows a controller of the subject the subscription without its command, and lets only the subscriber replay", async () => {
    const object = await seedEvents();
    await inDb(object, (sql) => putWire(sql, wire("w-bob-team", { who: "bob" })));
    expect((await op(object, "ana", "subscriptions.create", crashed)).body.ok).toBe(true);
    const listed = (await op(object, "bob", "subscriptions.list", {})).body.data?.["subscriptions"] as {
      spec: { handler: { run?: string } };
    }[];
    expect(listed[0]?.spec.handler.run).toBe("(only its subscriber reads the command)");
    const own = (await op(object, "ana", "subscriptions.list", {})).body.data?.["subscriptions"] as {
      spec: { handler: { run?: string } };
    }[];
    expect(own[0]?.spec.handler.run).toBe("restart-and-tell");
    const publish = { type: "service.crashed", subject: "svc", id: "c1", data: { exitCode: 1, restarts: 0 } };
    expect((await op(object, mac, "events.publish", publish)).body.ok).toBe(true);
    const listedDeliveries = (await op(object, "ana", "deliveries.list", {})).body.data?.["deliveries"] ?? [];
    const deliveryId = (listedDeliveries as { id: string }[])[0]!.id;
    expect((await op(object, "bob", "deliveries.cancel", { deliveryId })).body.ok).toBe(true);
    const replay = await op(object, "bob", "deliveries.replay", { deliveryId });
    expect(replay.body.error?.code).toBe("refused");
    expect((await op(object, "ana", "deliveries.replay", { deliveryId })).body.ok).toBe(true);
  });

  it("binds a place event to the machine that publishes it", async () => {
    const object = await seedEvents();
    const wake = { type: "place.wake", subject: "mac", id: "w1", data: { placeId: "mac", sleptMs: 10 } };
    expect((await op(object, mac, "events.publish", wake)).body.ok).toBe(true);
    expect(
      (await op(object, mac, "events.publish", { ...wake, id: "w2", data: { placeId: "other", sleptMs: 1 } }))
        .body.error?.code,
    ).toBe("refused");
    expect(
      (await op(object, mac, "events.publish", { ...wake, id: "w3", subject: "svc" })).body.error?.code,
    ).toBe("refused");
  });

  it("publishes an app.event of a card only from its machine, about that card, and never during a Pause", async () => {
    const object = await seedEvents();
    await inDb(object, (sql) => {
      putCard(
        sql,
        legacyCard({ id: "pc", kind: "place", placeId: null, roomId: "team", body: { name: "pc" } }),
      );
      putMember(sql, {
        id: "leaf-pc",
        kind: "leaf",
        verifier: "place",
        externalId: "pc",
        body: { name: "pc" },
      });
    });
    const signals = {
      on: "app.event",
      where: { subject: "svc", match: { name: "inbox.ready" } },
      handler: { kind: "op", op: "files.delete", input: { cardId: "app", path: null } },
    };
    // A subscriber needs event:app.event at view on the card.
    expect((await op(object, "bob", "subscriptions.create", signals)).body.error?.code).toBe("refused");
    expect((await op(object, "ana", "subscriptions.create", signals)).body.ok).toBe(true);
    const signal = {
      type: "app.event",
      subject: "svc",
      id: "app-1",
      data: { cardId: "svc", name: "inbox.ready", data: { items: 2 } },
    };
    const code = async (caller: Who, input: object) =>
      (await op(object, caller, "events.publish", input)).body.error?.code;
    expect(await code({ verifier: "place", externalId: "pc" }, signal)).toBe("refused");
    expect(await code("ana", signal)).toBe("refused");
    expect(await code(mac, { ...signal, data: { ...signal.data, cardId: "app" } })).toBe("refused");
    expect(await code(mac, { ...signal, data: { ...signal.data, name: "Inbox Ready" } })).toBe("invalid");
    const big = { ...signal, data: { ...signal.data, data: { text: "x".repeat(5000) } } };
    expect(await code(mac, big)).toBe("invalid");
    for (const mode of ["pause", "lockdown"]) {
      await inDb(object, (sql) => putMeta(sql, "pause_mode", mode));
      expect(await code(mac, signal), mode).toBe("paused");
    }
    await inDb(object, (sql) => putMeta(sql, "pause_mode", "off"));
    expect((await op(object, mac, "events.publish", signal)).body.data).toEqual({
      id: "app-1",
      deliveries: 1,
      skipped: 0,
    });
    const other = { ...signal, id: "app-2", data: { cardId: "svc", name: "other" } };
    expect((await op(object, mac, "events.publish", other)).body.data).toMatchObject({ deliveries: 0 });
  });

  it("keeps place sets off Wires, approvers and other sets, and keeps Deploy machines", async () => {
    const object = await seedEvents();
    const onDocker = await op(object, "ana", "wire.set", {
      wireId: null,
      targetKind: "room",
      targetId: "team",
      who: "place:docker",
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
    expect([onDocker.body.error?.code, onDocker.body.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("for runOn only"),
    ]);
    const asksDocker = await op(object, "ana", "wire.set", {
      wireId: null,
      targetKind: "room",
      targetId: "team",
      who: "bob",
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: "place:gpu",
      endsAt: null,
    });
    expect(asksDocker.body.error?.code).toBe("invalid");
    // A kernel set holds verified leaves, so a Wire may name it.
    const people = await op(object, "ana", "wire.set", {
      wireId: null,
      targetKind: "room",
      targetId: "team",
      who: "all:people",
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
    expect(people.body.ok).toBe(true);
    const nested = await op(object, "ana", "member.set", {
      memberId: null,
      kind: "set",
      name: "Builders",
      memberIds: ["place:docker"],
    });
    expect(nested.body.error?.code).toBe("invalid");
    const graph = await inDb(object, (sql) => loadGraph(sql));
    expect(
      approvedWireProblem(graph, {
        who: { memberId: "place:docker" as MemberId },
        level: "view",
        ops: null,
        needsPasskey: false,
        asks: null,
        expiresIn: null,
      }),
    ).toContain("for runOn only");
    const gone = await op(object, "ana", "member.delete", { memberId: DEPLOY_SET_ID });
    expect([gone.body.error?.code, gone.body.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("K-610"),
    ]);
    await expect(inDb(object, (sql) => store.deleteMember(sql, DEPLOY_SET_ID))).rejects.toThrow(
      "the set Deploy machines stays",
    );
  });

  it("lets the owner of a subject delete a subscription about it, also during a Pause", async () => {
    const object = await seedEvents();
    const created = await op(object, "ana", "subscriptions.create", crashed);
    const subscriptionId = created.body.data?.["subscriptionId"];
    expect((await op(object, "bob", "subscriptions.delete", { subscriptionId })).body.error?.code).toBe(
      "not-found",
    );
    await inDb(object, (sql) => putMeta(sql, "pause_mode", "pause"));
    expect((await op(object, "ana", "subscriptions.list", {})).body.data?.["subscriptions"]).toHaveLength(1);
    expect((await op(object, "ana", "subscriptions.delete", { subscriptionId })).body.ok).toBe(true);
    expect((await op(object, "ana", "subscriptions.list", {})).body.data).toEqual({ subscriptions: [] });
  });

  it("refuses everyone and a pull request run, and is no op for an Active Site button", async () => {
    const object = await seedEvents();
    const preview = { ...people.ci, preview: true, oidcPr: 4 };
    expect((await op(object, preview, "subscriptions.list", {})).body.error?.code).toBe("refused");
    const caller: Caller = {
      memberId: "ana" as MemberId,
      passkey: false,
      preview: false,
      ask: NO_ASK_HINT,
      plugin: null,
      siteButton: { cardId: "app" as CardId, grantedBy: "ana" as MemberId },
    };
    const refused = await runInDurableObject(stub(object), (_, state) =>
      runOp(state.storage, caller, "subscriptions.list", {}, Date.now(), {
        askKey: new Uint8Array(32),
        registry: createRegistry([]),
        body: null,
        publish: () => {},
        events: { engine: new EventEngine(state.storage), isOnline: () => false },
      }),
    );
    expect(refused.result).toMatchObject({ ok: false, error: { code: "refused" } });
  });

  type DeliveryRow = {
    subscriptionId: string;
    state: string;
    error: string | null;
    fallback: boolean;
    event: { id: string; causationId: string | null; depth: number; data: Record<string, unknown> };
  };
  const deliveriesOf = async (object: string) =>
    ((await op(object, "ana", "deliveries.list", {})).body.data?.["deliveries"] ?? []) as DeliveryRow[];
  const crash = (id: string) => ({
    type: "service.crashed",
    subject: "svc",
    id,
    data: { exitCode: 1, restarts: 0 },
  });

  it("ends the delivery of a stored op handler whose op a later rule forbids, without running it", async () => {
    const object = await seedEvents();
    // Stored as an older kitshn took it: card.set_data is no op that an op handler may run now.
    await runInDurableObject(stub(object), (_, state) =>
      new EventEngine(state.storage).putSubscription(
        "s-old",
        "ana" as MemberId,
        {
          on: "service.crashed",
          where: { subject: "svc" as CardId },
          handler: { kind: "op", op: "card.set_data", input: { cardId: "app", notes: "changed" } },
        },
        Date.now(),
        Date.now(),
      ),
    );
    expect((await op(object, mac, "events.publish", crash("c1"))).body.data).toMatchObject({ deliveries: 1 });
    await until(async () => (await deliveriesOf(object)).every((each) => each.state !== "pending"));
    expect((await deliveriesOf(object)).map((each) => [each.state, each.error])).toEqual([
      ["dead", "An op handler may not run card.set_data."],
    ]);
    expect(await inDb(object, (sql) => getCard(sql, "app")?.notes)).not.toBe("changed");
  });

  it("runs an op handler in kitshn as its subscriber, ends one that needs an Ask, and starts none during a Pause", async () => {
    const object = await seedEvents();
    const deleteOld = {
      on: "service.crashed",
      where: { subject: "svc" },
      handler: { kind: "op", op: "files.delete", input: { cardId: "app", path: null } },
    };
    const own = (await op(object, "ana", "subscriptions.create", deleteOld)).body.data?.["subscriptionId"];
    // bob takes the event, but changes the file only after ana approves: nobody approves a subscription's run.
    await inDb(object, (sql) => {
      putWire(sql, wire("w-bob-svc", { who: "bob", targetKind: "card", targetId: "svc", level: "view" }));
      putWire(sql, wire("w-bob-app", { who: "bob", targetKind: "card", targetId: "app", asks: "ana" }));
    });
    const bobs = (await op(object, "bob", "subscriptions.create", deleteOld)).body.data?.["subscriptionId"];
    expect([typeof own, typeof bobs]).toEqual(["string", "string"]);
    expect((await op(object, mac, "events.publish", crash("c1"))).body.data).toMatchObject({ deliveries: 2 });
    await until(async () => (await deliveriesOf(object)).every((each) => each.state !== "pending"));
    const ended = (await deliveriesOf(object)).map((each) => [each.subscriptionId, each.state, each.error]);
    expect(ended.toSorted((a, b) => (a[0] === own ? -1 : b[0] === own ? 1 : 0))).toEqual([
      [own, "succeeded", null],
      [bobs, "dead", NEEDS_ASK],
    ]);
    const report = await runInDurableObject(stub(object), (instance) => instance.usageRead(Date.now()));
    expect(report.operationUsage?.lastUsed["files.delete"]?.kitshn).toBe(report.day);
    expect(await inDb(object, (sql) => sql.exec("SELECT count(*) AS n FROM asks").one()["n"])).toBe(0);

    // A Pause keeps the delivery; the Resume runs it.
    expect((await op(object, "ana", "pause.set", { paused: true })).body.ok).toBe(true);
    expect((await op(object, mac, "events.publish", crash("c2"))).body.ok).toBe(true);
    expect((await deliveriesOf(object)).filter((each) => each.state === "pending")).toHaveLength(2);
    expect((await op(object, "ana", "pause.set", { paused: false })).body.ok).toBe(true);
    await until(async () => (await deliveriesOf(object)).every((each) => each.state !== "pending"));
  });

  it("gives the credentials of a lease to its holder only, read as the subscriber, all or nothing", async () => {
    const object = await seedEvents();
    expect(
      (await op(object, "ana", "secrets.set", { cardId: "vault", key: "TOKEN", value: "s3", preview: false }))
        .body.ok,
    ).toBe(true);
    expect(
      (await op(object, "ana", "values.set", { cardId: "vault", key: "MODE", value: "prod", preview: false }))
        .body.ok,
    ).toBe(true);
    const withSecrets = { ...crashed, secrets: ["vault"] };
    const created = await op(object, "ana", "subscriptions.create", withSecrets);
    await op(object, mac, "events.publish", crash("c1"));
    const claimed = (await op(object, mac, "deliveries.claim", {})).body.data?.["delivery"] as {
      deliveryId: string;
      attempt: number;
      credentials: boolean;
      timeoutMs: number;
    };
    expect([claimed.credentials, claimed.timeoutMs]).toEqual([true, DEFAULT_HANDLER_TIMEOUT_MS]);
    const lease = { deliveryId: claimed.deliveryId, attempt: claimed.attempt };
    // Only the encrypted key is named a secret, so a handler masks no plain value (K-1834).
    expect((await op(object, mac, "deliveries.credentials", lease)).body.data).toEqual({
      secrets: { TOKEN: "s3", MODE: "prod" },
      secretKeys: ["TOKEN"],
      repo: null,
    });
    expect(
      (await op(object, mac, "deliveries.credentials", { ...lease, attempt: 2 })).body.error,
    ).toMatchObject({
      code: "refused",
      message: expect.stringContaining("Fenced"),
    });
    expect((await op(object, "ana", "deliveries.credentials", lease)).body.error?.code).toBe("refused");
    await op(object, mac, "deliveries.complete", { ...lease, outcome: { _tag: "ack" } });
    expect((await op(object, mac, "deliveries.credentials", lease)).body.error?.code).toBe("refused");
    await op(object, "ana", "subscriptions.delete", {
      subscriptionId: created.body.data?.["subscriptionId"],
    });

    // bob runs on mac and takes the event, but reads nothing of the vault.
    await inDb(object, (sql) => {
      putWire(sql, wire("w-bob-mac", { who: "bob", targetKind: "card", targetId: "mac", ops: ["exec.run"] }));
      putWire(sql, wire("w-bob-svc", { who: "bob", targetKind: "card", targetId: "svc", level: "view" }));
    });
    expect((await op(object, "bob", "subscriptions.create", withSecrets)).body.ok).toBe(true);
    await op(object, mac, "events.publish", crash("c2"));
    const bobs = (await op(object, mac, "deliveries.claim", {})).body.data?.["delivery"] as {
      deliveryId: string;
      attempt: number;
    };
    const refused = await op(object, mac, "deliveries.credentials", {
      deliveryId: bobs.deliveryId,
      attempt: bobs.attempt,
    });
    expect(refused.body.error).toMatchObject({
      code: "refused",
      message: expect.stringContaining("secrets.inject on vault"),
    });
  });

  it("records the offline runs of a machine during a Pause, and pushes a failure unless notify is never", async () => {
    const object = await seedEvents();
    const jwk = await generateVapidJwk();
    await inDb(object, (sql) => {
      putMeta(sql, VAPID_META_KEY, jwk);
      writeDevices(sql, "ana", [
        {
          id: "ana-phone",
          endpoint: "https://push.example.com/ana-phone",
          keys: { p256dh: "p-key", auth: "a-key" },
          label: null,
          createdAt: 1,
        },
      ]);
    });
    const login = {
      on: "place.login",
      where: { subject: "mac" },
      runOn: "mac",
      handler: { kind: "command", run: "say-hi" },
      offline: true,
    };
    const loud = (await op(object, "ana", "subscriptions.create", login)).body.data?.["subscriptionId"];
    const quiet = (await op(object, "ana", "subscriptions.create", { ...login, notify: "never" })).body
      .data?.["subscriptionId"];
    await inDb(object, (sql) => putMeta(sql, "pause_mode", "pause"));
    const event = {
      id: "boot-1-login",
      type: "place.login",
      subject: "mac",
      seq: 1,
      time: Date.now() - 1000,
      data: { placeId: "mac", bootId: "boot-1" },
    };
    const run = { event, ok: false, error: "exit 1", attempts: 1, ranAt: Date.now() - 900 };
    const runs = [loud, quiet].map((subscriptionId) => ({ ...run, subscriptionId }));
    expect((await op(object, mac, "deliveries.report", { runs })).body.data).toEqual({
      results: ["recorded", "recorded"],
    });
    expect((await op(object, "ana", "deliveries.report", { runs })).body.error?.code).toBe("refused");
    const titles = () =>
      runInDurableObject(stub(object), (instance) =>
        instance.pushes.map(({ message }) => (message as { title: string }).title),
      );
    await until(async () => (await titles()).length > 0);
    await deliveriesOf(object);
    expect(await titles()).toEqual(["place.login handler failed on mac"]);
  });

  const SHA = "d".repeat(40);
  const pullRequest = (
    overrides: Partial<Extract<WebhookFact, { kind: "pr_synced" }>> = {},
  ): WebhookFact => ({
    kind: "pr_synced",
    repoId: "42",
    repo: "acme/shop",
    owner: "acme",
    pr: 7,
    action: "opened",
    baseRef: "main",
    headRef: "feature",
    headSha: SHA,
    fork: true,
    author: "eve",
    authorId: "99",
    headOwner: { login: "eve", id: "99" },
    ...overrides,
  });
  const deleteApp = { op: "files.delete", input: { cardId: "app", path: null } };

  it("publishes a GitHub webhook to the repo cards of its repo id only, and runs an untrusted fork's fallback in kitshn", async () => {
    const object = await seedEvents();
    await inDb(object, (sql) => {
      putCard(
        sql,
        fixture("shop", { roomId: "team", capabilities: { repo: { repo: "acme/shop", repoId: "42" } } }),
      );
      // The same name with another id is another repo: a rename or a new repo with an old name reaches no card.
      putCard(
        sql,
        fixture("old", { roomId: "team", capabilities: { repo: { repo: "acme/shop", repoId: "43" } } }),
      );
    });
    const prs = {
      on: "github.pr_synced",
      where: { subject: { room: "team" } },
      runOn: "mac",
      handler: { kind: "command", run: "make test" },
    };
    const withFallback = { ...prs, fallback: { when: "untrusted-fork", ...deleteApp } };
    expect((await op(object, "ana", "subscriptions.create", withFallback)).body.ok).toBe(true);
    expect((await op(object, "ana", "subscriptions.create", prs)).body.ok).toBe(true);
    await runInDurableObject(stub(object), (instance) => instance.online.add("mac"));
    // A branch of the repo itself: trusted, so both handlers run on mac.
    expect(await stub(object).githubWebhook("d-same", pullRequest({ fork: false }))).toEqual({
      cards: 1,
      deliveries: 2,
      budget: false,
    });
    // A fork of an author whom nothing trusts: only the fallback runs, in kitshn.
    expect(await stub(object).githubWebhook("d-fork", pullRequest())).toEqual({
      cards: 1,
      deliveries: 1,
      budget: false,
    });
    // GitHub redelivers with the same id, and no subscriber gets it twice.
    expect(await stub(object).githubWebhook("d-fork", pullRequest())).toEqual({
      cards: 1,
      deliveries: 0,
      budget: false,
    });
    expect(await stub(object).githubWebhook("d-none", pullRequest({ repoId: "44" }))).toEqual({
      cards: 0,
      deliveries: 0,
      budget: false,
    });
    await until(async () =>
      (await deliveriesOf(object)).some((each) => each.fallback && each.state !== "pending"),
    );
    const rows = await deliveriesOf(object);
    expect(
      rows.filter((each) => each.fallback).map((each) => [each.state, each.event.data["trusted"]]),
    ).toEqual([["succeeded", false]]);
    expect(
      rows.filter((each) => !each.fallback).map((each) => [each.state, each.event.data["trusted"]]),
    ).toEqual([
      ["pending", true],
      ["pending", true],
    ]);
  });

  it("carries the delivery of an op handler through the Job that it starts, and stops the chain at depth 4", async () => {
    const object = await seedEvents();
    // A crash of svc tears the Worker down; the end of each teardown tears it down again: a loop through Jobs.
    const teardown = { kind: "op", op: "cf-app.teardown", input: { cardId: "worker" } };
    const first = await op(object, "ana", "subscriptions.create", {
      on: "service.crashed",
      where: { subject: "svc" },
      handler: teardown,
    });
    const again = await op(object, "ana", "subscriptions.create", {
      on: "job.ended",
      where: { subject: "worker" },
      handler: teardown,
    });
    expect([first.body.ok, again.body.ok]).toEqual([true, true]);
    expect((await op(object, mac, "events.publish", crash("loop-1"))).body.data).toMatchObject({
      deliveries: 1,
    });
    const chain = async () =>
      (await deliveriesOf(object))
        .filter((each) => each.subscriptionId === again.body.data?.["subscriptionId"])
        .toSorted((a, b) => a.event.depth - b.event.depth);
    await until(async () => (await chain()).some((each) => each.state === "dead"));
    const crashed = (await deliveriesOf(object)).find(
      (each) => each.subscriptionId === first.body.data?.["subscriptionId"],
    )!;
    const rows = await chain();
    expect(rows.map((each) => [each.event.depth, each.state])).toEqual([
      [1, "succeeded"],
      [2, "succeeded"],
      [3, "succeeded"],
      [4, "dead"],
    ]);
    // Each job.ended names the delivery whose op started its Job.
    expect(rows[0]!.event.causationId).toBe((crashed as unknown as { id: string }).id);
    expect(rows[1]!.event.causationId).toBe((rows[0] as unknown as { id: string }).id);
    expect(await inDb(object, (sql) => sql.exec("SELECT count(*) AS n FROM job_causes").one()["n"])).toBe(4);
  });

  it("fills {event.<field>} of an op input from the event it runs for", async () => {
    const object = await seedEvents();
    const created = await op(object, "ana", "subscriptions.create", {
      on: "site.submitted",
      where: { subject: "app" },
      handler: {
        kind: "op",
        op: "files.delete",
        input: { cardId: "{event.collection}-{event.rowId}", path: null },
      },
    });
    expect(created.body.ok).toBe(true);
    // headRef is text that a stranger chooses: no input may take it.
    const refused = await op(object, "ana", "subscriptions.create", {
      on: "github.pr_synced",
      where: { subject: "app" },
      handler: { kind: "op", op: "files.delete", input: { cardId: "app", path: "{event.headRef}" } },
      trustedAuthorsOnly: false,
    });
    expect([refused.body.error?.code, refused.body.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("{event.headRef} is no field that an op input takes"),
    ]);
    const event = submission("app", "r1");
    expect(await stub(object).publishSiteSubmission(event)).toBe("ack");
    expect(await stub(object).publishSiteSubmission(event)).toBe("ack");
    await until(async () => (await deliveriesOf(object)).every((each) => each.state !== "pending"));
    // The op ran for the card that the event named: orders-r1, which does not exist.
    expect((await deliveriesOf(object)).map((each) => [each.state, each.error])).toEqual([
      ["dead", expect.stringContaining("orders-r1")],
    ]);
  });

  it("publishes job.ended and site.submitted at the depth of the op handler delivery behind them", async () => {
    const object = await seedEvents();
    for (const on of ["job.ended", "site.submitted"])
      expect(
        (
          await op(object, "ana", "subscriptions.create", {
            on,
            where: { subject: "svc" },
            handler: { kind: "op", ...deleteApp },
          })
        ).body.ok,
      ).toBe(true);
    await runInDurableObject(stub(object), (instance, state) => {
      const sql = state.storage.sql;
      for (const id of ["j-plain", "j-deep"])
        store.putJob(sql, {
          id,
          placeId: "mac",
          cardId: "svc",
          kind: "exec.run",
          caller: "ana",
          state: "failed",
          progress: null,
          summary: null,
          createdAt: Date.now(),
          exitCode: 1,
          endedAt: Date.now(),
        });
      store.putJobCause(sql, "j-deep", { deliveryId: "d-cause", depth: 3 });
      for (const jobId of ["j-plain", "j-deep"])
        instance.publish([
          {
            event: {
              type: "job.updated",
              jobId,
              state: "failed",
              cardId: "svc",
              kind: "exec.run",
              progress: null,
            },
            to: "all",
          },
        ]);
    });
    expect(await stub(object).publishSiteSubmission(submission("svc", "r1"))).toBe("ack");
    expect(
      await stub(object).publishSiteSubmission(submission("svc", "r2", { deliveryId: "d-site", depth: 3 })),
    ).toBe("ack");
    expect(await stub(object).publishSiteSubmission(submission("gone", "r3"))).toBe("ack");
    await until(async () => (await deliveriesOf(object)).every((each) => each.state !== "pending"));
    const ended = (await deliveriesOf(object)).map((each) => [
      each.event.data["jobId"] ?? each.event.data["rowId"],
      each.event.causationId,
      each.event.depth,
      each.state,
    ]);
    expect(
      ended.toSorted(([a], [b]) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)),
    ).toEqual([
      ["j-deep", "d-cause", 4, "dead"],
      ["j-plain", null, 0, "succeeded"],
      ["r1", null, 0, "succeeded"],
      ["r2", "d-site", 4, "dead"],
    ]);
  });
});

describe("external app consent", () => {
  const choice = {
    op: "studio.mcp.full_access",
    cardIds: ["studio-a", "studio-b"],
    duration: "7d",
    preview: false,
  };
  const approve = { answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  async function setup(initiatorId = "ana") {
    const object = await seed();
    const connectionId = crypto.randomUUID();
    const ref = { connectionId, cardId: "studio-a" };
    const proposal = {
      ...ref,
      initiatorId,
      clientName: "Orbit",
      redirectHost: "orbit.example.com",
      returnHost: "studio.example.com",
      returnPath: "/oauth/mcp/kitshn-continue",
      modes: [{ op: choice.op, label: "Full access", description: "Can run commands", level: "control" }],
    };
    await inDb(object, (sql) => {
      for (const id of ["a", "b", "c"]) {
        putCard(sql, legacyCard({ id, kind: "place", placeId: null, roomId: "team", body: { name: id } }));
        putCard(
          sql,
          fixture("studio-" + id, { placeId: id, roomId: "team", capabilities: { "external:studio": {} } }),
        );
        putMember(sql, {
          id: "place-" + id,
          kind: "leaf",
          verifier: "place",
          externalId: id,
          body: { name: id },
        });
      }
      putWire(sql, wire("link", { who: "place-a", targetKind: "card", targetId: "studio-b" }));
      putWire(sql, wire("entry", { who: "bob", targetKind: "card", targetId: "studio-a", level: "view" }));
      putWire(sql, wire("delegate", { who: "bob", ops: ["client.grant"], asks: "ana" }));
      putPluginKv(
        sql,
        DAEMON_EXPOSURES_KIND,
        "a/studio",
        new TextEncoder().encode(
          JSON.stringify([
            { cardId: ref.cardId, hostname: proposal.returnHost, service: { kind: "port", port: 80 } },
          ]),
        ).buffer as ArrayBuffer,
      );
    });
    const plugin = (name: string, input: unknown, place = "a", now = Date.now()) =>
      runInDurableObject(
        stub(object),
        async (_, state) =>
          (
            await runOp(
              state.storage,
              {
                memberId: ("place-" + place) as MemberId,
                passkey: false,
                preview: false,
                ask: NO_ASK_HINT,
                plugin: { name: "studio", placeId: place as CardId },
              },
              name,
              input,
              now,
              {
                host: "kit.example.com",
                askKey: new Uint8Array(32),
                registry: createRegistry([]),
                body: null,
                publish: () => {},
              },
            )
          ).result,
      );
    const propose = async () => {
      expect(await plugin("client.propose", proposal)).toEqual({
        ok: true,
        data: { url: "https://kit.example.com/ask/client-" + connectionId },
      });
    };
    const table = (id: string, at = Date.now()) =>
      inDb(object, (sql) => clientGrants(sql, loadGraph(sql), id as CardId, at).get("studio-" + id) ?? []);
    const grant = async (patch: Record<string, unknown> = {}, passkey = false) => {
      const { preview, ...input } = { ...choice, connectionId, ...patch };
      const check = () => op(object, initiatorId as Who, "client.preview", input);
      if (preview) return check();
      const review = "review" in patch ? patch.review : ((await check()).body.data?.review ?? "");
      return op(
        object,
        initiatorId as Who,
        "client.grant",
        { ...input, review },
        { passkeyRoute: passkey, passkeyApp: passkey },
      );
    };
    const review = async () =>
      (await op(object, initiatorId as Who, "client.review", { connectionId })).body.data;
    return { object, ref, connectionId, plugin, proposal, propose, grant, review, table };
  }
  it("connects no client on a passkey login that a combined Wire no longer takes", async () => {
    const { object, propose, grant, review, table } = await setup("bob");
    await runInDurableObject(stub(object), (_, { storage }) => {
      deleteWire(storage.sql, "delegate");
      migrateV3(storage, "activate-identity");
      changeIdentity(
        storage,
        {
          revision: identitySnapshot(storage.sql).revision,
          wires: [
            {
              id: "combined",
              targetKind: "room",
              targetId: "team",
              who: "bob",
              level: "control",
              ops: null,
              endsAt: null,
              requirements: [
                { kind: "approval", memberId: "ana" as MemberId },
                { kind: "verification", methods: ["access-passkey"], maxAgeMs: 600_000 },
              ],
            },
          ],
        },
        { extendedWrites: true, supported: () => true, authorize: () => true },
      );
    });
    await propose();
    await grant({}, true);
    const askId = (await review())!.askId as string;
    const provedAt = (ago: number) =>
      inDb(object, (sql) => {
        sql.exec(
          "UPDATE asks SET spec=json_set(spec,'$.callerPasskeyAt',?) WHERE id=?",
          Date.now() - ago,
          askId,
        );
      });
    await provedAt(11 * 60_000);
    expect((await op(object, "ana", "ask.answer", { askId, ...approve })).body.error?.code).toBe("refused");
    expect(await table("a")).toEqual([]);
    await provedAt(9 * 60_000);
    expect((await op(object, "ana", "ask.answer", { askId, ...approve })).body.ok).toBe(true);
    expect(await table("a")).toHaveLength(2);
  });
  it("binds the visitor and return host, grants only selected destinations, and withdraws one or all during Pause", async () => {
    const { object, ref, connectionId, plugin, proposal, propose, grant, review, table } = await setup();
    expect((await plugin("client.propose", { ...proposal, returnHost: "other.example.com" })).ok).toBe(false);
    expect((await plugin("client.propose", { ...proposal, returnPath: "//invalid.example" })).ok).toBe(false);
    expect(
      (await plugin("client.propose", { ...proposal, modes: [{ ...proposal.modes[0], op: "wire.set" }] })).ok,
    ).toBe(false);
    expect((await op(object, "ana", "client.propose", proposal)).body.ok).toBe(false);
    await propose();
    await propose();
    expect((await plugin("client.status", ref, "b")).ok).toBe(false);
    expect((await op(object, "bob", "client.review", { connectionId })).body.ok).toBe(false);
    expect((await review())?.targets).toEqual([
      expect.objectContaining({ cardId: "studio-a" }),
      expect.objectContaining({ cardId: "studio-b" }),
    ]);
    expect((await grant({ cardIds: ["studio-c"] })).body.ok).toBe(false);
    expect((await grant({ preview: true })).body.data?.decision).toBe("run");
    expect(await table("a")).toEqual([]);
    expect((await grant()).body).toMatchObject({ ok: true, data: { decision: "run" } });
    expect((await grant()).body.ok).toBe(false);
    const local = await table("a");
    expect(local).toHaveLength(2);
    expect(await table("b")).toEqual([local[1]]);
    expect(local[1]).toMatchObject({
      entryPlaceId: "a",
      connectionId,
      cardId: "studio-b",
      placeId: "b",
      level: "control",
      op: choice.op,
    });
    expect(await table("b", Date.now() + 8 * 24 * HOUR)).toEqual([]);
    expect(await table("c")).toEqual([]);
    expect(await plugin("client.status", ref)).toMatchObject({
      ok: true,
      data: { state: "approved", memberId: local[0]!.memberId, cardIds: choice.cardIds },
    });
    expect(await review()).toMatchObject({
      state: "approved",
      returnUrl: "https://studio.example.com/oauth/mcp/kitshn-continue?connectionId=" + connectionId,
    });
    await op(object, "ana", "pause.set", { paused: true });
    expect((await op(object, "ana", "client.revoke", { connectionId, cardId: "studio-b" })).body.ok).toBe(
      true,
    );
    expect(await table("b")).toEqual([]);
    expect(await table("a")).toEqual([local[0]]);
    expect((await plugin("client.disconnect", ref)).ok).toBe(true);
    expect(await table("a")).toEqual([]);
    expect(await review()).toMatchObject({ state: "revoked" });
  });
  it("requires the reviewed Cards, duration and approval route on confirmation", async () => {
    const { object, propose, grant, table } = await setup("bob");
    await propose();
    const review = (await grant({ preview: true })).body.data?.review;
    expect(review).toEqual(expect.any(String));
    for (const patch of [{ review: "" }, { review, duration: "forever" }, { review, cardIds: ["studio-b"] }])
      expect((await grant(patch)).body.error?.code).toBe("refused");
    await inDb(object, (sql) => putWire(sql, wire("new-owner", { who: "bob" })));
    expect((await grant({ review })).body.error?.code).toBe("refused");
    expect(await table("b")).toEqual([]);
    expect((await grant()).body.data?.decision).toBe("run");
  });
  it("preserves the Ask that a person reviewed even when stronger proof is available", async () => {
    const { object, propose, grant, review, table } = await setup("bob");
    await inDb(object, (sql) => putWire(sql, wire("strong", { who: "bob", needsPasskey: true })));
    await propose();
    expect((await grant({}, true)).body.data?.decision).toBe("ask");
    const askId = (await review())?.askId;
    expect((await op(object, "ana", "ask.answer", { askId, ...approve })).body.ok).toBe(true);
    const changeId = await inDb(object, (sql) =>
      String(
        sql
          .exec<{ id: number }>("SELECT id FROM changes WHERE summary=?", "ask.answer " + askId + " once")
          .one().id,
      ),
    );
    expect((await op(object, "ana", "change.undo", { changeId })).body.error?.code).toBe("refused");
    expect(await table("b")).toHaveLength(1);
  });
  it("binds the entry label when the request selects only a remote Card", async () => {
    const { object, propose, grant, review, table } = await setup("bob");
    await propose();
    await grant({ cardIds: ["studio-b"] });
    const askId = (await review())?.askId;
    expect(askId).toBeTruthy();
    await inDb(object, (sql) => putCard(sql, { ...getCard(sql, "studio-a")!, name: "Different entry" }));
    expect((await op(object, "ana", "ask.answer", { askId, ...approve })).body.ok).toBe(false);
    expect(await table("b")).toEqual([]);
  });
  it("offers a passkey when plain Wires have no common approver", async () => {
    const { object, propose, grant, review } = await setup("bob");
    await inDb(object, (sql) => {
      deleteWire(sql, "delegate");
      putWire(sql, wire("local-ask", { targetKind: "card", targetId: "studio-a", who: "bob", asks: "ci" }));
      putWire(sql, wire("remote-ask", { targetKind: "card", targetId: "studio-b", who: "bob", asks: "ana" }));
    });
    await propose();
    // bob may open the Cards and not see their machines (`map/hidden-machine`).
    const asked = await review();
    for (const name of [
      asked?.entryName,
      ...((asked?.targets ?? []) as { name: string }[]).map((each) => each.name),
    ])
      expect(name).toMatch(/ · a machine that you can't see$/);
    expect((await grant({ preview: true })).body.data).toMatchObject({
      decision: "refuse",
      reason: expect.stringContaining("No common approver"),
    });
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("strong-local", { targetKind: "card", targetId: "studio-a", who: "bob", needsPasskey: true }),
      ),
    );
    expect((await grant({ preview: true })).body.data).toMatchObject({
      decision: "ask",
      needsPasskey: true,
      approver: "ana",
    });
    expect((await grant({}, true)).body.ok).toBe(true);
    expect(
      (await op(object, "ana", "ask.answer", { askId: (await review())?.askId, ...approve })).body.ok,
    ).toBe(true);
  });
  it("keeps pending and denied choices private and releases the pending slot", async () => {
    const { object, propose, grant, review, ref, plugin } = await setup("bob");
    await propose();
    await grant();
    const hidden = { memberId: null, op: null, endsAt: null, cardIds: [] };
    expect(await plugin("client.status", ref)).toMatchObject({ data: { state: "pending", ...hidden } });
    expect(
      (await op(object, "ana", "ask.answer", { askId: (await review())?.askId, answer: "deny" })).body.ok,
    ).toBe(true);
    expect(await plugin("client.status", ref)).toMatchObject({ data: { state: "denied", ...hidden } });
    expect(
      await inDb(
        object,
        (sql) =>
          sql
            .exec<{ state: string }>("SELECT state FROM client_connections WHERE id=?", ref.connectionId)
            .one().state,
      ),
    ).toBe("denied");
  });
  it("routes one Ask and commits an independent connection without a retry", async () => {
    const { object, propose, grant, review, table } = await setup("bob");
    await propose();
    expect((await grant()).body).toMatchObject({ ok: true, data: { decision: "ask", approver: "ana" } });
    const askId = (await review())?.askId;
    expect(await table("a")).toEqual([]);
    expect((await op(object, "ana", "ask.answer", { askId, ...approve })).body).toMatchObject({
      ok: true,
      data: { grants: { active: expect.any(Array) } },
    });
    expect(await table("a")).toHaveLength(2);
    expect((await op(object, "ana", "ask.answer", { askId, ...approve })).body.ok).toBe(false);
    expect((await op(object, "ana", "ask.answer", { askId, answer: "revoke" })).body.ok).toBe(true);
    expect(await table("b")).toEqual([]);
    expect(await review()).toMatchObject({ state: "revoked" });
  });
  it("requires proof only when the operative grant requires it", async () => {
    const { object, propose, grant, table } = await setup();
    await inDb(object, (sql) => {
      deleteWire(sql, "w-team");
      putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID, needsPasskey: true }));
    });
    await propose();
    expect((await grant({ preview: true })).body.data).toMatchObject({ needsPasskey: true });
    expect((await grant()).body.error?.code).toBe("passkey");
    expect((await grant({ cardIds: ["studio-b"] }, true)).body.ok).toBe(true);
    expect(await table("a")).toEqual([expect.objectContaining({ cardId: "studio-b" })]);
  });
  it("does not borrow authority from a second Card with an Ask", async () => {
    const { object, propose, grant, table } = await setup("bob");
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("direct", { who: "bob", targetKind: "card", targetId: "studio-a", ops: ["client.grant"] }),
      ),
    );
    await propose();
    expect((await grant({ preview: true })).body.data?.decision).toBe("refuse");
    expect((await grant()).body.ok).toBe(false);
    expect(await table("a")).toEqual([]);
    expect((await grant({ cardIds: ["studio-b"] })).body.data?.decision).toBe("ask");
  });
  it("retains the original limit and expires the delegated Wire locally", async () => {
    const { object, propose, grant, table } = await setup("bob");
    await inDb(object, (sql) =>
      putWire(sql, wire("temporary", { who: "bob", endsAt: Date.now() + 48 * HOUR })),
    );
    await propose();
    expect((await grant({ duration: "forever", preview: true })).body.data?.decision).toBe("refuse");
    expect((await grant({ duration: "1d" })).body.ok).toBe(true);
    const [row] = await table("b");
    expect(row?.endsAt).toBeTypeOf("number");
    await inDb(object, (sql) => deleteWire(sql, "temporary"));
    expect(await table("b", row!.endsAt! - 1)).toHaveLength(1);
    expect(await table("b", row!.endsAt!)).toEqual([]);
  });
  it("withdraws the pending Ask during Pause and cannot revive it on Resume", async () => {
    const { object, propose, grant, review, connectionId, table } = await setup("bob");
    await propose();
    await grant();
    const askId = (await review())?.askId;
    await op(object, "ana", "pause.set", { paused: true });
    expect((await op(object, "ana", "ask.answer", { askId, ...approve })).body.error?.code).toBe("paused");
    expect((await op(object, "bob", "client.revoke", { connectionId, cardId: null })).body.ok).toBe(true);
    await op(object, "ana", "pause.set", { paused: false });
    expect((await op(object, "ana", "ask.answer", { askId, ...approve })).body.ok).toBe(false);
    expect(await review()).toMatchObject({ state: "denied" });
    expect(await table("b")).toEqual([]);
  });
  it("does not restore withdrawn destinations or client identities via map Undo", async () => {
    const { object, propose, grant, table, review } = await setup();
    await propose();
    await grant();
    const [row] = await table("b");
    const wireId = await inDb(
      object,
      (sql) =>
        [...loadGraph(sql).wires.values()].find((w) => w.who === row!.memberId && w.targetId === "studio-b")!
          .id,
    );
    const removed = await op(object, "ana", "wire.delete", { wireId });
    expect(removed.body.ok).toBe(true);
    expect(
      (await op(object, "ana", "change.undo", { changeId: removed.body.data?.changeId })).body.error?.code,
    ).toBe("refused");
    expect(await table("b")).toEqual([]);
    expect(await review()).toMatchObject({ state: "approved", cardIds: ["studio-a"] });
    const deleted = await op(object, "ana", "member.delete", { memberId: row!.memberId });
    expect(deleted.body.ok).toBe(true);
    expect(
      (await op(object, "ana", "change.undo", { changeId: deleted.body.data?.changeId })).body.error?.code,
    ).toBe("refused");
    expect(await review()).toMatchObject({ state: "revoked" });
  });
  it("keeps connections to the same client independent across retry, direct edits and removal", async () => {
    const { object, propose, grant, proposal, table, ref, plugin } = await setup();
    await propose();
    await grant();
    const next = crypto.randomUUID();
    expect((await plugin("client.propose", { ...proposal, connectionId: next })).ok).toBe(true);
    expect((await grant({ connectionId: next })).body.ok).toBe(true);
    const before = await table("b");
    expect(new Set(before.map((row) => row.memberId)).size).toBe(2);
    const first = before.find((r) => r.connectionId === ref.connectionId)!;
    const second = before.find((r) => r.connectionId === next)!;
    const wireId = await inDb(object, (sql) => {
      const original = [...loadGraph(sql).wires.values()].find(
        (w) => w.who === first.memberId && w.targetId === "studio-b",
      )!;
      putWire(sql, { ...original, ops: ["studio.mcp.read_only"], level: "view" });
      return original.id;
    });
    expect(await table("b")).toEqual([second]);
    expect((await plugin("client.disconnect", ref)).ok).toBe(true);
    expect(await inDb(object, (sql) => getWire(sql, wireId))).toMatchObject({ level: "view" });
    expect(await table("b")).toEqual([second]);
    expect((await op(object, "ana", "member.delete", { memberId: second.memberId })).body.ok).toBe(true);
    expect(await table("b")).toEqual([]);
  });
  it("returns to the consent page only after proof on the passkey route", async () => {
    const { object, connectionId } = await setup();
    const path = "/op/passkey/start?client=" + connectionId;
    expect((await request(object, "ana", path)).status).toBe(403);
    expect((await request(object, "ana", path, {}, true)).headers.get("location")).toBe(
      "https://kit.example.com/ask/client-" + connectionId,
    );
    expect(
      (await request(object, "ana", "/op/passkey/start?client=//elsewhere.example", {}, true)).headers.get(
        "location",
      ),
    ).toBe("https://kit.example.com/");
  });
  it("rejects stale requests, lost links and denied consent without creating a Member", async () => {
    const { object, propose, grant, review, table, ref, plugin } = await setup("bob");
    await propose();
    expect(await plugin("client.status", ref, "a", Date.now() + HOUR)).toMatchObject({
      data: { state: "expired" },
    });
    await grant();
    const askId = (await review())?.askId;
    await inDb(object, (sql) => deleteWire(sql, "link"));
    expect((await op(object, "ana", "ask.answer", { askId, ...approve })).body.ok).toBe(false);
    expect((await op(object, "ana", "ask.answer", { askId, answer: "deny" })).body.ok).toBe(true);
    expect((await review())?.state).toBe("denied");
    expect(await table("a")).toEqual([]);
    expect(
      await inDb(object, (sql) => findLeaf(loadGraph(sql), "place", "a/studio:client/" + ref.connectionId)),
    ).toBeNull();
  });
});
