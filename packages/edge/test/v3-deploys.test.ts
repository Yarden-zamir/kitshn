// Safe Compose deploys in the Worker (#384): the release state of a card, config drift after a store change, the
// routing of `deploy.redeploy`, and the release record of a Job in `jobs.list`.
import { runInDurableObject } from "cloudflare:test";
import type { CardId, MemberId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import {
  getCard,
  getPluginKv,
  jobsOfCard,
  putCard,
  putJob,
  putMember,
  putRoom,
  putWire,
  recentChanges,
  type Job,
  type Wire,
} from "../src/v3/db/store.ts";
import { syncProxyLinks } from "../src/v3/kernel/deploy.ts";
import { ENV_FINGERPRINT_KIND, readFingerprint } from "../src/v3/kernel/drift.ts";
import { jobsFor } from "../src/v3/kernel/job-builds.ts";
import { jobView } from "../src/v3/kernel/exec.ts";
import { linesOfVersion } from "../src/v3/kernel/version-lines.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";
import { inDb, stub, testEnv, wire } from "./kernel.ts";
import { card } from "../src/v3/db/testkit.ts";

type Identity = { verifier: string; externalId: string } & Record<string, unknown>;
const ana: Identity = { verifier: "person", externalId: "ana@example.com" };
const bob: Identity = { verifier: "person", externalId: "bob@example.com" };
const shop: Identity = { verifier: "repo", externalId: "acme/shop", oidcRepoId: "777", oidcRunId: "9001" };

async function op(object: string, who: Identity, name: string, input: unknown) {
  const response = await worker.fetch(
    new Request(`https://kit.example.com/op/${name}`, {
      method: "POST",
      body: JSON.stringify(input),
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...who, passkeyApp: false }),
      },
    }),
    testEnv,
  );
  return (await response.json()) as {
    ok: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message: string };
  };
}
const data = async (object: string, who: Identity, name: string, input: unknown) => {
  const answer = await op(object, who, name, input);
  if (!answer.ok) throw new Error(`${name}: ${JSON.stringify(answer)}`);
  return answer.data as Record<string, unknown>;
};

const RELEASE = "20261207120000-abc1234-1a2b";
const meta = {
  releaseTag: RELEASE,
  previousReleaseTag: null,
  commit: "abc1234",
  imageDigest: `sha256:${"a".repeat(64)}`,
  strategy: "blue-green",
  slot: "b",
  retainedReleases: [RELEASE],
};

/**
 * ana owns kitshn. `web` is a compose-app of the repo acme/shop (id 777) on the machine `box`, with the convention
 * store `web-secrets` (DB) and a stored recipe whose env reads DB.
 */
async function seed(body: Record<string, unknown> = {}) {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    putRoom(sql, { id: "team", parentRoomId: null, name: "team" });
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
      body: {},
    });
    putWire(sql, wire("w-owner", {}));
    putWire(sql, wire("w-shop", { targetId: "team", who: "repo:acme/shop" }));
    putCard(sql, card("box", { roomId: "team", capabilities: { place: {} } }));
    putCard(
      sql,
      card("web", {
        roomId: "team",
        placeId: "box",
        capabilities: { workload: { driver: "compose", appKey: "app", repoId: "777", ...body } },
      }),
    );
    putCard(sql, card("web-secrets", { roomId: "team", capabilities: { values_meta: {} } }));
    putCard(sql, card("other", { roomId: "team", capabilities: { values_meta: {} } }));
  });
  await data(object, ana, "secrets.set", {
    cardId: "web-secrets",
    key: "DB",
    value: "first-secret",
    preview: false,
  });
  await data(object, shop, "deploy.recipe_save", {
    source: { commit: "abc1234", sha256: "f".repeat(64) },
    inputs: {
      zone: "example.com",
      zones: ["example.com"],
      repo: { owner: "acme", name: "shop", slug: "shop" },
    },
    apps: {
      app: {
        compose: { file: "compose.yml", hostname: "shop.example.com", strategy: "blue-green" },
        env: { DB: { kind: "secret" } },
      },
    },
    cards: { app: "web" },
  });
  return object;
}

const deployJob = (object: string, kind: Job["kind"] = "deploy"): Job => ({
  id: `job-${object.slice(0, 8)}-${kind}`,
  placeId: "box",
  cardId: "web",
  kind,
  caller: "ana",
  state: "succeeded",
  progress: { deploy: meta },
  summary: null,
  createdAt: 1,
});

/** A deploy of `web` ended, as the daemon reports it. */
async function deployed(object: string, kind: Job["kind"] = "deploy") {
  await runInDurableObject(stub(object), async (instance, state) => {
    const job = deployJob(object, kind);
    putJob(state.storage.sql, job);
    await instance.finishJob(job);
  });
}

/** The workload config of the app card `web`, where its release state and drift live. */
const bodyOf = (object: string) =>
  inDb(object, (sql) => getCard(sql, "web")!.capabilities.workload!.config as Record<string, unknown>);

describe("the release state of an app card", () => {
  it("keeps the active release and a fingerprint of its env after a deploy", async () => {
    const object = await seed();
    await deployed(object);
    const body = await bodyOf(object);
    expect(body["deploy"]).toMatchObject({
      activeRelease: RELEASE,
      retainedReleases: [RELEASE],
      strategy: "blue-green",
    });
    expect(await inDb(object, (sql) => readFingerprint(sql, "web" as never))).toMatch(/^[0-9a-f]{16}$/);
    // A restart changes no release, so it keeps no fingerprint of its own.
    expect(JSON.stringify(body)).not.toContain("first-secret");
  });

  it("keeps the release and the page of a preview too, but no fingerprint", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), async (instance, { storage: { sql } }) => {
      const web = getCard(sql, "web")!;
      putCard(sql, { ...web, links: [{ relation: "preview_of", toCardId: "other", config: { pr: 1 } }] });
      const job = { ...deployJob(object), summary: "compose.deploy_bundle" };
      const says = { lines: [{ text: "Address: a" }], content: "c" };
      sql.exec(
        "INSERT INTO deploy_starts(card_id,job,op,caller,plan,state,upload,at) VALUES('web',?,'deploy.start','ana','p','staging',?,?)",
        job.id,
        JSON.stringify({ actions: null, says }),
        Date.now(),
      );
      putJob(sql, job);
      await instance.finishJob(job);
      expect(linesOfVersion(sql, "web" as CardId, RELEASE)).toEqual(says);
      expect(readFingerprint(sql, "web" as CardId)).toBeNull();
    });
    expect((await bodyOf(object))["deploy"]).toMatchObject({ activeRelease: RELEASE });
  });

  it("answers the release record of a Job in jobs.list, and records rollback and restart Jobs", async () => {
    const object = await seed();
    await deployed(object, "rollback");
    await inDb(object, (sql) => putJob(sql, { ...deployJob(object, "restart"), progress: null }));
    // `jobs.list` answers `jobView` of each row; the kernel tests have no machines, so it runs here directly.
    const listed = await inDb(object, (sql) =>
      jobsOfCard(sql, "web", ["rollback", "restart"]).map((job) =>
        jobView(loadGraph(sql), jobsFor(loadGraph(sql), "ana" as MemberId, 0)(job)),
      ),
    );
    expect(listed.map((job) => [job.kind, job.deploy])).toEqual(
      expect.arrayContaining([
        ["rollback", meta],
        ["restart", null],
      ]),
    );
  });
});

describe("config drift", () => {
  it("marks an app out of date when a store that it reads changes, and clears it when the edit is undone", async () => {
    const object = await seed();
    await deployed(object);
    await data(object, ana, "secrets.set", {
      cardId: "web-secrets",
      key: "DB",
      value: "second-secret",
      preview: false,
    });
    const drifted = await bodyOf(object);
    expect(drifted["configDrift"]).toEqual({ since: expect.any(Number), stores: ["web-secrets"] });
    expect(JSON.stringify(drifted)).not.toContain("second-secret");

    await data(object, ana, "secrets.set", {
      cardId: "web-secrets",
      key: "DB",
      value: "first-secret",
      preview: false,
    });
    expect((await bodyOf(object))["configDrift"]).toBeUndefined();
  });

  it("counts the keys of the app card itself and of its secrets vaults (secrets)", async () => {
    const object = await seed();
    await data(object, shop, "deploy.recipe_save", {
      source: { commit: "abc1234", sha256: "f".repeat(64) },
      inputs: {
        zone: "example.com",
        zones: ["example.com"],
        repo: { owner: "acme", name: "shop", slug: "shop" },
      },
      apps: {
        app: {
          compose: { file: "compose.yml", hostname: "shop.example.com", strategy: "blue-green" },
          secrets: ["other"],
        },
      },
      cards: { app: "web" },
    });
    await deployed(object);
    await data(object, ana, "values.set", { cardId: "web", key: "MODE", value: "fast", preview: false });
    expect((await bodyOf(object))["configDrift"]).toMatchObject({ stores: ["web"] });
    await deployed(object);
    expect((await bodyOf(object))["configDrift"]).toBeUndefined();
    await data(object, ana, "secrets.set", { cardId: "other", key: "API", value: "k", preview: false });
    expect((await bodyOf(object))["configDrift"]).toMatchObject({ stores: ["other"] });
  });

  it("counts a key that the app takes from its own card with no mention in the recipe", async () => {
    const object = await seed();
    await data(object, ana, "secrets.delete", { cardId: "web-secrets", key: "DB", preview: false });
    const set = (value: string) =>
      data(object, ana, "secrets.set", { cardId: "web", key: "DB", value, preview: false });
    await set("on-the-card");
    await deployed(object);
    await set("rotated");
    expect((await bodyOf(object))["configDrift"]).toMatchObject({ stores: ["web"] });
    await set("on-the-card");
    expect((await bodyOf(object))["configDrift"]).toBeUndefined();
  });

  it("ignores preview values and stores that the app does not read, and counts a bindings change", async () => {
    const object = await seed();
    await deployed(object);
    await data(object, ana, "secrets.set", {
      cardId: "web-secrets",
      key: "DB",
      value: "for-previews",
      preview: true,
    });
    await data(object, ana, "secrets.set", {
      cardId: "other",
      key: "DB",
      value: "elsewhere",
      preview: false,
    });
    expect((await bodyOf(object))["configDrift"]).toBeUndefined();

    await data(object, ana, "stores.set_bindings", {
      cardId: "web",
      bindings: { stores: ["other"], pins: { DB: "other" } },
    });
    expect((await bodyOf(object))["configDrift"]).toEqual({ since: expect.any(Number), stores: [] });
    // A new deploy takes the current values, so the app is up to date again.
    await deployed(object);
    expect((await bodyOf(object))["configDrift"]).toBeUndefined();
  });

  it("drops the release state, the drift and the fingerprint when the app is torn down", async () => {
    const object = await seed();
    await deployed(object);
    await data(object, ana, "secrets.set", {
      cardId: "web-secrets",
      key: "DB",
      value: "second-secret",
      preview: false,
    });
    expect(await bodyOf(object)).toHaveProperty("configDrift");
    await deployed(object, "teardown");
    const body = await bodyOf(object);
    expect(body).not.toHaveProperty("deploy");
    expect(body).not.toHaveProperty("configDrift");
    expect(await inDb(object, (sql) => getPluginKv(sql, ENV_FINGERPRINT_KIND, "web"))).toBeNull();
  });

  it("marks nothing for an app that kitshn never fingerprinted", async () => {
    const object = await seed();
    await data(object, ana, "secrets.set", {
      cardId: "web-secrets",
      key: "DB",
      value: "second-secret",
      preview: false,
    });
    expect((await bodyOf(object))["configDrift"]).toBeUndefined();
  });
});

describe("deploy.redeploy", () => {
  it("restarts the active release on the machine when kitshn holds every key", async () => {
    const object = await seed();
    await deployed(object);
    // The kernel tests have no `/connect`, so the machine path ends at the missing daemon link.
    const answer = await op(object, ana, "deploy.redeploy", { cardId: "web" });
    expect(answer.error?.code).toBe("offline");
  });

  it("runs the GitHub workflow when it must rebuild or a key comes from no store", async () => {
    const object = await seed();
    await deployed(object);
    expect(await data(object, ana, "deploy.redeploy", { cardId: "web", rebuild: true })).toEqual({
      mode: "github-dispatch",
      repo: "acme/shop",
      branch: "main",
      url: "https://github.com/acme/shop/actions/workflows/kitshn.yml",
    });
    await data(object, ana, "secrets.delete", { cardId: "web-secrets", key: "DB", preview: false });
    expect((await data(object, ana, "deploy.redeploy", { cardId: "web" }))["mode"]).toBe("github-dispatch");
    expect(await runInDurableObject(stub(object), (instance) => instance.dispatches)).toEqual([
      "777 default",
      "777 default",
    ]);
  });

  it("runs the workflow for a key that a KITSHN_ param gave over a secrets card, instead of the card's value", async () => {
    const object = await seed();
    await data(object, ana, "secrets.set", { cardId: "web", key: "TOKEN", value: "card", preview: false });
    const recipe = (params: readonly string[]) => ({
      source: { commit: "abc1234", sha256: "f".repeat(64) },
      inputs: {
        zone: "example.com",
        zones: ["example.com"],
        repo: { owner: "acme", name: "shop", slug: "shop" },
      },
      apps: {
        app: {
          compose: { file: "compose.yml", hostname: "shop.example.com", strategy: "blue-green" },
          env: { DB: { kind: "secret" } },
          secrets: true,
        },
      },
      cards: { app: "web" },
      ...(params.length === 0 ? {} : { params }),
    });
    await data(object, shop, "deploy.recipe_save", recipe(["TOKEN"]));
    await deployed(object);
    // The deploy took TOKEN from its param, which kitshn does not hold: only the workflow gives it again.
    expect((await data(object, ana, "deploy.redeploy", { cardId: "web" }))["mode"]).toBe("github-dispatch");
    // With no param, the card's own key is the value, and the machine path runs (offline in these tests).
    await data(object, shop, "deploy.recipe_save", recipe([]));
    expect((await op(object, ana, "deploy.redeploy", { cardId: "web" })).error?.code).toBe("offline");
  });

  it("gives an app the key of its own card only for a Member that may read it", async () => {
    const object = await seed();
    await data(object, ana, "secrets.delete", { cardId: "web-secrets", key: "DB", preview: false });
    await data(object, ana, "secrets.set", { cardId: "web", key: "DB", value: "own", preview: false });
    await deployed(object);
    // ana reads the key, so the machine starts the app again (offline in these tests).
    expect((await op(object, ana, "deploy.redeploy", { cardId: "web" })).error?.code).toBe("offline");
    await inDb(object, (sql) => {
      putMember(sql, {
        id: "bob",
        kind: "leaf",
        verifier: "person",
        externalId: bob.externalId,
        body: { name: "bob" },
      });
      // Every deploy op, and no read of a key: the release never starts with a key that bob may not read.
      const ops = ["deploy.*", "compose.*", "stores.*"];
      putWire(sql, wire("w-bob", { targetKind: "card", targetId: "web", who: "bob", ops }));
      putWire(sql, wire("w-bob-store", { targetKind: "card", targetId: "web-secrets", who: "bob" }));
      putWire(sql, wire("w-bob-other", { targetKind: "card", targetId: "other", who: "bob" }));
    });
    expect((await data(object, bob, "deploy.redeploy", { cardId: "web" }))["mode"]).toBe("github-dispatch");
  });

  it("sends a rollback for a key of a param to the workflow, not to the card that holds it too", async () => {
    const object = await seed();
    await data(object, ana, "secrets.delete", { cardId: "web-secrets", key: "DB", preview: false });
    await data(object, ana, "secrets.set", { cardId: "web", key: "DB", value: "own", preview: false });
    await data(object, shop, "deploy.recipe_save", {
      source: { commit: "abc1234", sha256: "f".repeat(64) },
      inputs: {
        zone: "example.com",
        zones: ["example.com"],
        repo: { owner: "acme", name: "shop", slug: "shop" },
      },
      apps: {
        app: {
          compose: { file: "compose.yml", hostname: "shop.example.com", strategy: "blue-green" },
          env: { DB: { kind: "secret" } },
        },
      },
      cards: { app: "web" },
      params: ["DB"],
    });
    await deployed(object);
    // The kernel tests have no machine plugins, so this asks for the env that `compose.rollback` starts with.
    const env = await runInDurableObject(stub(object), (instance) =>
      instance["appEnvOf"]("web" as CardId, { memberId: "ana" as MemberId, passkey: false }),
    );
    expect(env).toEqual({
      elsewhere:
        "No store gives DB (KITSHN_DB of the workflow gives it, so DB of web is not used: remove the parameter to take it from the card) of web. Run kitshn rollback from its workflow.",
    });
  });

  it("refuses a caller that may not use a store of the app, and never runs the workflow for it", async () => {
    const object = await seed();
    await deployed(object);
    await inDb(object, (sql) => {
      putMember(sql, {
        id: "bob",
        kind: "leaf",
        verifier: "person",
        externalId: bob.externalId,
        body: { name: "bob" },
      });
      putWire(sql, wire("w-bob", { targetKind: "card", targetId: "web", who: "bob" }));
    });
    const answer = await op(object, bob, "deploy.redeploy", { cardId: "web" });
    expect(answer.error?.code).toBe("refused");
    expect(await runInDurableObject(stub(object), (instance) => instance.dispatches)).toEqual([]);
  });

  it("answers the CLI command for an app with no repo, and refuses a card that is no app", async () => {
    const object = await seed({ repoId: undefined });
    await inDb(object, (sql) => {
      const card = getCard(sql, "web")!;
      const { repoId: _repoId, ...rest } = card.capabilities.workload!.config;
      putCard(sql, {
        ...card,
        capabilities: { ...card.capabilities, workload: { ...card.capabilities.workload!, config: rest } },
      });
    });
    expect(await data(object, ana, "deploy.redeploy", { cardId: "web" })).toEqual({
      mode: "cli-required",
      command: "kitshn deploy --app app",
    });
    expect((await op(object, ana, "deploy.redeploy", { cardId: "web-secrets" })).error?.code).toBe("invalid");
  });
});

describe("the proxies of a Compose app (syncProxyLinks)", () => {
  const proxyCard = (id: string, roomId: string) => ({
    ...card(id, { roomId, placeId: null, capabilities: { proxy: {} } }),
  });
  /** `web` and its proxies: `llm` in team (which repo acme/shop controls), `hidden` in a Room it does not reach. */
  async function seedProxies() {
    const object = await seed();
    await inDb(object, (sql) => {
      putRoom(sql, { id: "locked", parentRoomId: null, name: "locked" });
      putCard(sql, proxyCard("llm", "team"));
      putCard(sql, proxyCard("maps", "team"));
      putCard(sql, proxyCard("hidden", "locked"));
      const web = getCard(sql, "web")!;
      // A `uses` link to a card that is no proxy is not the recipe's to drop.
      putCard(sql, { ...web, links: [...web.links, { relation: "uses", toCardId: "other", config: {} }] });
    });
    return object;
  }
  const sync = (object: string, cardId: string, proxies: readonly string[], memberId = "repo:acme/shop") =>
    runInDurableObject(stub(object), (_, state) =>
      syncProxyLinks(
        state.storage,
        cardId as CardId,
        proxies,
        { memberId: memberId as MemberId, passkey: false },
        Date.now(),
      ),
    );
  const usesOf = async (object: string, cardId: string) =>
    (await inDb(object, (sql) => getCard(sql, cardId)))!.links
      .filter((link) => link.relation === "uses")
      .map((link) => link.toCardId)
      .sort();

  it("links the proxies of the recipe, unlinks a dropped one, and keeps other uses links", async () => {
    const object = await seedProxies();
    expect(await sync(object, "web", ["maps", "llm"])).not.toBeNull();
    expect(await usesOf(object, "web")).toEqual(["llm", "maps", "other"]);
    expect(await inDb(object, (sql) => recentChanges(sql, 1)[0]?.summary)).toBe(
      "deploy.start web: proxies llm, maps",
    );
    // The same list changes nothing and records nothing.
    expect(await sync(object, "web", ["llm", "maps"])).toBeNull();
    expect(await sync(object, "web", ["llm"])).not.toBeNull();
    expect(await usesOf(object, "web")).toEqual(["llm", "other"]);
  });

  it("refuses a proxy that the deployer cannot call, a card that is missing or no proxy, and a proxy card", async () => {
    const object = await seedProxies();
    const refusal = async (cardId: string, proxies: readonly string[]) => {
      try {
        await sync(object, cardId, proxies);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    // One answer for a proxy out of reach and a card that does not exist.
    expect(await refusal("web", ["hidden"])).toContain("You may not call the proxy card hidden");
    expect(await refusal("web", ["nope"])).toContain("You may not call the proxy card nope");
    expect(await refusal("web", ["other"])).toContain("other is no proxy card");
    expect(await refusal("llm", ["maps"])).toContain("is a proxy card");
    expect(await usesOf(object, "web")).toEqual(["other"]);
  });

  it("gives a preview card no proxies", async () => {
    const object = await seedProxies();
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("web-pr-1", {
          roomId: "team",
          placeId: "box",
          links: [{ relation: "preview_of", toCardId: "web", config: { pr: 1 } }],
          capabilities: { workload: { driver: "compose", status: "online" } },
        }),
      ),
    );
    expect(await sync(object, "web-pr-1", ["llm"])).toBeNull();
    expect(await usesOf(object, "web-pr-1")).toEqual([]);
  });
});

// The refusal of a repo's first deploy to a card that the recipe names: kitshn asks nobody (`deploys/new-app`). It says
// why the card would land in a default Room, and what helps, without echoing recipe values or hidden Room names.
const HIDDEN_ROOM = "Secret Launches";
/** ana owns kitshn, the zone example.com has its card, and the repo acme/shop holds nothing yet. */
async function seedFirstDeploy(withDeployRoom: boolean) {
  const object = crypto.randomUUID();
  await runInDurableObject(stub(object), (instance, state) => {
    const sql = state.storage.sql;
    putMember(sql, {
      id: "ana",
      kind: "leaf",
      verifier: "person",
      externalId: "ana@example.com",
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
    putRoom(sql, { id: "team", parentRoomId: null, name: "team" });
    // The default Room of a first deploy, under a name that the repo may not see.
    if (withDeployRoom) putRoom(sql, { id: "r-deploys", parentRoomId: null, name: "Deployments" });
    putRoom(sql, { id: "r-hidden", parentRoomId: null, name: HIDDEN_ROOM });
    instance.zoneNames = ["example.com"];
    syncZoneCards(sql, ["example.com"]);
  });
  return object;
}

async function ensure(object: string, input: Record<string, unknown>) {
  const response = await worker.fetch(
    new Request("https://kit.example.com/op/deploy.ensure_card", {
      method: "POST",
      body: JSON.stringify({
        cardId: "shop",
        key: "app",
        driver: "cf-worker",
        hostnames: ["shop.example.com"],
        ...input,
      }),
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...shop, passkeyApp: false }),
      },
    }),
    testEnv,
  );
  return {
    status: response.status,
    body: (await response.json()) as { ok: boolean; error?: { code: string; message: string } },
  };
}

const grantWire = (object: string, fields: Partial<Wire> & { id: string }) =>
  runInDurableObject(stub(object), (_, state) => putWire(state.storage.sql, wire(fields.id, fields)));

describe("the refusal of a first deploy", () => {
  it("says that a missing suggested Room fell back to Private, and how to ask an owner", async () => {
    const object = await seedFirstDeploy(false);
    const { status, body } = await ensure(object, { suggest: { room: "Everyone" } });
    expect([status, body.error?.code]).toEqual([403, "refused"]);
    const message = body.error!.message;
    expect(message).toContain("room:private");
    // The Room comes first, and nothing says whether kitshn has the domain.
    expect(message).not.toMatch(/domain|example\.com/);
    expect(message).toContain("suggest.room names no Room that exists here");
    expect(message).toContain("default Room Private");
    expect(message).toContain("Everyone is a Member. Choose a Room for placement.");
    expect(message).toContain("Leave card out for a new app: kitshn then asks an owner once.");
    expect(message).not.toContain(HIDDEN_ROOM);
  });

  it("names no Room that the repo may not see, and never echoes the suggestion", async () => {
    const object = await seedFirstDeploy(true);
    const secret = "sk-live-0123456789abcdef";
    const { body } = await ensure(object, { suggest: { room: secret } });
    const message = body.error!.message;
    expect(body.error?.code).toBe("refused");
    expect(message).toContain("suggest.room names no Room that exists here");
    expect(message).not.toContain(secret);
    expect(message).not.toContain("Everyone is a Member");
    expect(message).not.toContain("Deployments");
    expect(message).not.toContain(HIDDEN_ROOM);
    expect(
      await runInDurableObject(stub(object), (_, state) => getCard(state.storage.sql, "shop")),
    ).toBeNull();
  });

  it("names only the zone when the repo already holds the Room", async () => {
    const object = await seedFirstDeploy(true);
    await grantWire(object, {
      id: "w-shop-team",
      targetId: "team",
      who: "repo:acme/shop",
      ops: ["deploy.ensure_card"],
    });
    const { body } = await ensure(object, { suggest: { room: "team" } });
    const message = body.error!.message;
    expect(body.error?.code).toBe("refused");
    expect(message).toContain(
      "You may not use the domain of shop.example.com here yet. Ask for it with domains.add.",
    );
    expect(message).not.toContain("room:team");
    expect(message).not.toContain("suggest.room");
  });

  it("asks instead of refusing once the repo holds an asks Wire on the Room", async () => {
    const object = await seedFirstDeploy(true);
    await grantWire(object, {
      id: "w-shop-team",
      targetId: "team",
      who: "repo:acme/shop",
      ops: ["deploy.ensure_card"],
      asks: "ana",
    });
    const { status, body } = await ensure(object, { suggest: { room: "team" } });
    expect(status).toBe(202);
    expect(body.error).toBeUndefined();
  });
});
