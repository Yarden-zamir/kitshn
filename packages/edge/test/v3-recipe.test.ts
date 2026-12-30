// The recipe contracts of the Worker: typed env checks and values (`stores.check`, `stores.env`, `stores.consumers`,
// `stores.set_bindings`), stored compiled recipes (`deploy.recipe_*`), and the `suggest` of a first deploy.
import "./old-approvals.ts";
import { runInDurableObject } from "cloudflare:test";
import { KERNEL_NAMESPACES, KITSHN_ROOM_ID, PLACE_EDGE_ID, REQUEST_HEADER } from "@kitshn/core";
import { BUILT_IN_PLUGINS, RECIPE_RESERVED_NAMES, pluginNameProblem } from "@kitshn/core/plugin-names";
import { describe, expect, it } from "vitest";
import {
  addMemberEdge,
  deleteWire,
  getCard,
  getRoom,
  putCard,
  putMember,
  putRoom,
  putWire,
  type Wire,
} from "../src/v3/db/store.ts";
import { EVERYONE_IDENTITY } from "../src/v3/kernel/router.ts";
import { findLeaf, loadGraph } from "../src/v3/kernel/graph.ts";
import { syncZoneCards } from "../src/v3/kernel/zones.ts";
import { RECIPE_CARD_KIND, recipeByRepoId, saveRecipe } from "../src/v3/kernel/recipes.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";
import { inDb, stub, testEnv } from "./kernel.ts";
import { card } from "../src/v3/db/testkit.ts";

type Identity = { verifier: string; externalId: string } & Record<string, unknown>;
const ana: Identity = { verifier: "person", externalId: "ana@example.com" };
const bob: Identity = { verifier: "person", externalId: "bob@example.com" };
const eve: Identity = { verifier: "person", externalId: "eve@example.com" };
const shop: Identity = { verifier: "repo", externalId: "acme/shop", oidcRepoId: "777", oidcRunId: "9001" };
const shopPreview: Identity = { ...shop, preview: true, oidcPr: 5 };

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

interface Answer {
  ok: boolean;
  data?: Record<string, unknown>;
  askId?: string;
  error?: { code: string; message: string };
}
async function op(
  object: string,
  who: Identity,
  name: string,
  input: unknown,
  requestId?: string,
  passkeyApp = false,
) {
  const response = await worker.fetch(
    new Request(`https://kit.example.com/op/${passkeyApp ? "passkey/" : ""}${name}`, {
      method: "POST",
      body: JSON.stringify(input),
      headers: {
        [TEST_OBJECT_HEADER]: object,
        ...(requestId && { [REQUEST_HEADER]: requestId }),
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...who, passkeyApp }),
      },
    }),
    testEnv,
  );
  return { status: response.status, body: (await response.json()) as Answer };
}
/** A call on `/public/op`, which runs as `everyone` whatever login it carries. */
async function publicOp(object: string, name: string, input: unknown) {
  const response = await worker.fetch(
    new Request(`https://kit.example.com/public/op/${name}`, {
      method: "POST",
      body: JSON.stringify(input),
      headers: { [TEST_OBJECT_HEADER]: object },
    }),
    testEnv,
  );
  return { status: response.status, body: (await response.json()) as Answer };
}
const data = async (object: string, who: Identity, name: string, input: unknown) => {
  const answer = await op(object, who, name, input);
  if (!answer.body.ok) throw new Error(`${name}: ${JSON.stringify(answer.body)}`);
  return answer.body.data as Record<string, unknown>;
};
async function askView(object: string, who: Identity, askId: string) {
  const response = await worker.fetch(
    new Request(`https://kit.example.com/api/asks/${askId}`, {
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...who, passkeyApp: false }),
      },
    }),
    testEnv,
  );
  return (await response.json()) as Record<string, unknown> & { deploy: Record<string, unknown> | null };
}

const PREVIEW = "web-pr-5";
/** The preview of `web` for the pull request of `shopPreview`, as its deploy makes it. */
async function previewOfWeb(object: string, bindings?: object) {
  await inDb(object, (sql) => {
    const capabilities = { workload: { driver: "compose" } };
    const links = [{ relation: "preview_of", toCardId: "web", config: { pr: 5 } }] as const;
    putCard(sql, card(PREVIEW, { roomId: "team", name: "web #5", capabilities, links }));
    putWire(sql, wire("w-shop-pr", { targetKind: "card", targetId: PREVIEW, who: "repo:acme/shop" }));
  });
  if (bindings) await data(object, ana, "stores.set_bindings", { cardId: PREVIEW, bindings });
}

/**
 * Rooms owner, team and Deployments; ana owns kitshn; bob views the app card `web`. The repo `acme/shop` controls
 * `web` and uses the stores of team. Stores: `web-secrets` (the convention store of `web`), `shared` and `shared2`
 * (both give AMB), `vals`.
 */
async function seed() {
  const object = crypto.randomUUID();
  await inDb(object, (sql) => {
    for (const [id, name] of [
      ["owner", "owner"],
      ["team", "team"],
      ["deployments", "Deployments"],
    ] as const)
      putRoom(sql, { id, parentRoomId: null, name });
    for (const [id, who] of [
      ["ana", ana],
      ["bob", bob],
      ["eve", eve],
    ] as const)
      putMember(sql, {
        id,
        kind: "leaf",
        verifier: who.verifier,
        externalId: who.externalId,
        body: { name: id },
      });
    putMember(sql, {
      id: "repo:acme/shop",
      kind: "leaf",
      verifier: "repo",
      externalId: "acme/shop",
      body: { name: "acme/shop" },
    });
    putMember(sql, { id: "approvers", kind: "set", body: { name: "Approvers" } });
    addMemberEdge(sql, "approvers", "ana");
    putMember(sql, { id: "family", kind: "set", body: { name: "Family" } });
    putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID }));
    putWire(
      sql,
      wire("w-shop-deploy", { targetId: "deployments", who: "repo:acme/shop", asks: "approvers" }),
    );
    // Reading the keys of a card takes control with the read ops: a deploy injects them.
    putWire(
      sql,
      wire("w-shop-stores", {
        who: "repo:acme/shop",
        level: "control",
        ops: ["secrets.read.*", "values.read.*"],
      }),
    );
    putCard(sql, card("web", { roomId: "team", capabilities: { workload: { driver: "compose" } } }));
    putWire(sql, wire("w-shop-web", { targetKind: "card", targetId: "web", who: "repo:acme/shop" }));
    putWire(sql, wire("w-bob-web", { targetKind: "card", targetId: "web", who: "bob", level: "view" }));
    for (const id of ["web-secrets", "shared", "shared2", "vals"])
      putCard(sql, card(id, { roomId: "team", capabilities: { values_meta: {} } }));
  });
  for (const [cardId, key, value] of [
    ["web-secrets", "DB", "short"],
    ["web-secrets", "PREV", "prod-only-secret"],
    ["shared", "SMTP_PASS", "smtp-secret-value"],
    ["shared", "AMB", "amb-one-secret"],
    ["shared2", "AMB", "amb-two-secret"],
    ["vals", "MAX", "42"],
  ])
    await data(object, ana, cardId === "vals" ? "values.set" : "secrets.set", {
      cardId,
      key,
      value,
      preview: false,
    });
  return object;
}

const ENV = {
  DB: { kind: "secret", minLength: 8 },
  MAIL: { kind: "secret" },
  AMB: { kind: "secret" },
  OPT: { kind: "secret", optional: true },
  PREV: { kind: "secret", preview: "override" },
  LOG: { kind: "value", type: "oneOf", values: ["debug", "info"], default: "info" },
  MAX: { kind: "value", type: "int", min: 1, max: 9 },
  BUILT: { kind: "literal", value: "2026-12-06" },
};
const BINDINGS = {
  stores: ["shared", "shared2", "vals"],
  aliases: { MAIL: { storeId: "shared", key: "SMTP_PASS" } },
};
const SECRETS = ["short", "prod-only-secret", "smtp-secret-value", "amb-one-secret", "amb-two-secret"];

const statuses = (check: Record<string, unknown>) =>
  Object.fromEntries(
    (check["keys"] as { key: string; status: string; previewStatus: string }[]).map((each) => [
      each.key,
      `${each.status}/${each.previewStatus}`,
    ]),
  );

describe("typed env: stores.check, stores.env and the bindings of the map (K-808)", () => {
  it("checks every key in both modes by its source, and never answers a secret value", async () => {
    const object = await seed();
    await data(object, ana, "stores.set_bindings", { cardId: "web", bindings: BINDINGS });
    const check = await data(object, ana, "stores.check", { cardId: "web", env: ENV });
    expect(statuses(check)).toEqual({
      DB: "invalid/invalid",
      MAIL: "valid/valid",
      AMB: "ambiguous/ambiguous",
      OPT: "optional/optional",
      PREV: "valid/preview-off",
      LOG: "default/default",
      MAX: "invalid/invalid",
      BUILT: "constant/constant",
    });
    const keys = check["keys"] as {
      key: string;
      source: unknown;
      candidates: string[];
      message: string | null;
    }[];
    expect(keys.find((each) => each.key === "DB")).toMatchObject({
      source: { storeId: "web-secrets", storeKey: "DB", via: "convention" },
      message: "needs at least 8 characters, has 5",
    });
    expect(keys.find((each) => each.key === "MAIL")?.source).toEqual({
      storeId: "shared",
      storeKey: "SMTP_PASS",
      via: "alias",
    });
    expect(keys.find((each) => each.key === "AMB")?.candidates).toEqual(["shared", "shared2"]);
    expect(check["blocksDeploy"]).toEqual(["DB", "AMB", "MAX"]);
    expect(check["breaksPreviews"]).toEqual(["DB", "AMB", "PREV", "MAX"]);
    const text = JSON.stringify(check);
    for (const secret of SECRETS) expect(text).not.toContain(secret);

    // A pin settles the ambiguous key; a candidate value is checked before it is saved, and never echoed.
    const pinned = await data(object, ana, "stores.check", {
      cardId: "web",
      env: ENV,
      bindings: { ...BINDINGS, pins: { AMB: "shared2" } },
      candidate: { storeId: "web-secrets", key: "DB", value: "a-long-enough-password" },
    });
    expect(statuses(pinned)).toMatchObject({ DB: "valid/valid", AMB: "valid/valid" });
    expect(JSON.stringify(pinned)).not.toContain("a-long-enough-password");
  });

  it("shows a key of a store that the caller may not see as hidden, and tells nothing of that store", async () => {
    const object = await seed();
    await data(object, ana, "stores.set_bindings", { cardId: "web", bindings: BINDINGS });
    const check = await data(object, bob, "stores.check", { cardId: "web", env: ENV });
    // vals is wired and bob does not see it, so even LOG could come from it.
    expect(statuses(check)).toMatchObject({
      DB: "hidden/hidden",
      MAIL: "hidden/hidden",
      LOG: "hidden/hidden",
      BUILT: "constant/constant",
    });
    expect(check["blocksDeploy"]).toEqual(expect.arrayContaining(["DB", "MAIL", "LOG"]));
    for (const each of check["keys"] as { key: string; kind: string; message: unknown; source: unknown }[]) {
      if (each.kind === "literal") continue;
      expect(each.source).toBeNull();
      if (each.key === "MAIL") expect(each.message).toBeNull();
      else expect(each.message).toBe("a wired store is hidden from this caller");
    }
    expect((await op(object, eve, "stores.check", { cardId: "web", env: ENV })).body.error?.code).toBe(
      "refused",
    );
  });

  it("answers a viewer the same for a store that exists and one that does not, through env and bindings", async () => {
    const object = await seed();
    const probe = async (storeId: string) => {
      const check = await data(object, bob, "stores.check", {
        cardId: "web",
        env: {
          FROM: { kind: "secret", from: storeId },
          KEYED: { kind: "secret", from: storeId, key: "SMTP_PASS" },
          WIRED: { kind: "secret" },
          VALUE: { kind: "value", type: "string", from: storeId, default: "x" },
        },
        bindings: { stores: [storeId], noConvention: true },
      });
      return check["keys"];
    };
    const real = await probe("shared");
    expect(real).toEqual(await probe("no-such-store"));
    expect(real).toEqual(await probe("vals"));
    for (const each of real as { key: string; status: string; message: unknown; candidates: unknown }[])
      expect([each.status, each.candidates]).toEqual(["hidden", []]);
    // previewStores swap targets must not leak whether an arbitrary card id exists either.
    const probeSwap = async (storeId: string) =>
      (
        await data(object, bob, "stores.check", {
          cardId: "web",
          env: { SEC: { kind: "secret" } },
          bindings: {},
          previewStores: { "web-secrets": storeId },
        })
      )["keys"];
    const swappedReal = await probeSwap("shared");
    expect(swappedReal).toEqual(await probeSwap("no-such-store"));
    expect(swappedReal).toEqual(await probeSwap("vals"));
    expect(swappedReal).toMatchObject([{ previewStatus: "hidden", previewMessage: null }]);
    // The owner sees every card, so it learns that a store does not exist.
    const owner = await data(object, ana, "stores.check", {
      cardId: "web",
      env: { FROM: { kind: "secret", from: "no-such-store" } },
    });
    expect(owner["keys"]).toMatchObject([
      { status: "missing", message: "the store no-such-store does not exist" },
    ]);
    // A visitor with no login checks nothing, not even of an app that everyone views.
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-everyone-web", { targetKind: "card", targetId: "web", who: "everyone", level: "view" }),
      ),
    );
    for (const name of ["stores.check", "stores.consumers"])
      expect(
        (await publicOp(object, name, { cardId: name === "stores.check" ? "web" : "shared" })).body.error
          ?.code,
      ).toBe("refused");
  });

  it("agrees with stores.env on a key that its store lacks, a store that does not exist, and preview swaps", async () => {
    const object = await seed();
    await data(object, ana, "stores.set_bindings", { cardId: "web", bindings: BINDINGS });
    const env = {
      // An alias to a store that lacks the key: the default stands in, in both.
      LEVEL: { kind: "value", type: "string", from: "vals", key: "NOPE", default: "info" },
      // A `from` store that does not exist stops the deploy instead of falling back to the params.
      GONE: { kind: "secret", from: "no-such-store" },
      AMB: { kind: "secret" },
      MAIL: { kind: "secret" },
    };
    const previewStores = { shared: "shared2" };
    const check = await data(object, shop, "stores.check", { cardId: "web", env, previewStores });
    const keys = Object.fromEntries(
      (check["keys"] as { key: string; status: string; previewStatus: string }[]).map((each) => [
        each.key,
        each,
      ]),
    );
    expect(keys["LEVEL"]).toMatchObject({ status: "default", previewStatus: "default" });
    expect(keys["GONE"]?.status).toBe("hidden");
    // previews.stores swaps shared to shared2, so both wired stores are one: AMB is no longer ambiguous in previews.
    expect(keys["AMB"]).toMatchObject({ status: "ambiguous", previewStatus: "valid" });
    // The swap reaches the alias too: shared2 has no SMTP_PASS.
    expect(keys["MAIL"]).toMatchObject({ status: "valid", previewStatus: "missing" });

    const prod = await data(object, shop, "stores.env", { cardId: "web", env });
    expect(prod["missing"]).toContain("LEVEL");
    expect(prod["problems"]).toEqual(
      expect.arrayContaining([
        { key: "GONE", message: "comes from a store that this deploy may not see" },
        expect.objectContaining({ key: "AMB" }),
      ]),
    );
    await previewOfWeb(object, BINDINGS);
    const preview = await data(object, shopPreview, "stores.env", { cardId: PREVIEW, env, previewStores });
    expect(preview["values"]).toMatchObject({ AMB: "amb-two-secret" });
    expect(preview["problems"]).not.toContainEqual(expect.objectContaining({ key: "AMB" }));
    // A pattern that backtracks without bound never reaches the Worker's RegExp.
    const redos = await op(object, shop, "stores.check", {
      cardId: "web",
      env: { SLOW: { kind: "secret", pattern: "^(a+)+$" } },
    });
    expect(redos.body.error?.code).toBe("invalid");
  });

  it("tells a caller with a Wire for one key nothing about the other keys of the card", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putWire(sql, wire("w-eve-web", { targetKind: "card", targetId: "web", who: "eve", level: "view" }));
      putWire(
        sql,
        wire("w-eve-amb", { targetKind: "card", targetId: "shared", who: "eve", ops: ["secrets.read.AMB"] }),
      );
    });
    const env = {
      AMB: { kind: "secret", from: "shared", key: "AMB" },
      MAIL: { kind: "secret", from: "shared", key: "SMTP_PASS" },
      NOPE: { kind: "secret", from: "shared", key: "NOPE" },
    };
    const check = await data(object, eve, "stores.check", { cardId: "web", env });
    const keys = Object.fromEntries(
      (check["keys"] as { key: string; status: string }[]).map((each) => [each.key, each.status]),
    );
    // A sibling that exists and one that does not answer alike, so the check probes no key name.
    expect(keys).toEqual({ AMB: "valid", MAIL: "hidden", NOPE: "hidden" });
    for (const secret of SECRETS) expect(JSON.stringify(check)).not.toContain(secret);
  });

  it("refuses bindings to a card that does not exist, and to a caller without control", async () => {
    const object = await seed();
    const notStore = await op(object, ana, "stores.set_bindings", {
      cardId: "web",
      bindings: { stores: ["no-such-card"] },
    });
    expect(notStore.body.error?.code).toBe("invalid");
    expect(
      (await op(object, bob, "stores.set_bindings", { cardId: "web", bindings: {} })).body.error?.code,
    ).toBe("refused");
  });

  it("gives a deploy the values of its stores, names missing keys for the params fallback, and applies preview rules", async () => {
    const object = await seed();
    await data(object, ana, "stores.set_bindings", {
      cardId: "web",
      bindings: { ...BINDINGS, pins: { AMB: "shared" } },
    });
    const env = {
      MAIL: ENV.MAIL,
      AMB: ENV.AMB,
      PREV: ENV.PREV,
      LOG: ENV.LOG,
      BUILT: ENV.BUILT,
      NEW: { kind: "secret" },
    };
    expect(await data(object, shop, "stores.env", { cardId: "web", env })).toEqual({
      values: {
        MAIL: "smtp-secret-value",
        AMB: "amb-one-secret",
        PREV: "prod-only-secret",
        BUILT: "2026-12-06",
      },
      // The secret keys, and never the literal BUILT.
      secretKeys: ["MAIL", "AMB", "PREV"],
      missing: ["LOG", "NEW"],
      reasons: {},
      problems: [],
    });
    await previewOfWeb(object, { ...BINDINGS, pins: { AMB: "shared" } });
    const preview = await data(object, shopPreview, "stores.env", {
      cardId: PREVIEW,
      // Its own card has other convention stores, so the recipe names this one.
      env: { ...env, PREV: { ...ENV.PREV, from: "web-secrets" } },
      previewStores: { shared: null },
    });
    // previews.stores drops shared: MAIL goes to the params fallback, and AMB comes from the other wired store.
    expect(preview).toEqual({
      values: { AMB: "amb-two-secret", BUILT: "2026-12-06" },
      secretKeys: ["AMB"],
      missing: ["MAIL", "LOG", "NEW"],
      reasons: {},
      problems: [{ key: "PREV", message: "needs preview:PREV in web-secrets" }],
    });
  });

  it("lists the consumers of a store and the keys that apps want, and checks a value edit against each consumer", async () => {
    const object = await seed();
    await data(object, ana, "stores.set_bindings", { cardId: "web", bindings: BINDINGS });
    await data(object, shop, "deploy.recipe_save", {
      source: { commit: "abc", sha256: "f".repeat(64) },
      inputs: {
        zone: "example.com",
        zones: ["example.com"],
        repo: { owner: "acme", name: "shop", slug: "shop" },
      },
      apps: {
        app: {
          compose: { file: "compose.yml", hostname: "shop.example.com" },
          env: { ...ENV, REGION: { kind: "value", type: "string" } },
        },
      },
      cards: { app: "web" },
    });
    const consumers = await data(object, ana, "stores.consumers", { cardId: "shared" });
    expect(consumers["consumers"]).toEqual([
      expect.objectContaining({
        cardId: "web",
        envKey: "MAIL",
        storeKey: "SMTP_PASS",
        via: "alias",
        status: "valid",
      }),
      // shared2 gives AMB too, so the store side can pin it.
      expect.objectContaining({ cardId: "web", envKey: "AMB", status: "ambiguous", via: "wired" }),
    ]);
    // Any card holds keys of both kinds, so each wired card may give the key that no card gives yet.
    const region = { cardId: "web", appKey: "app", envKey: "REGION", kind: "value", constraint: "string" };
    expect(consumers["wanted"]).toEqual([region]);
    const values = await data(object, ana, "stores.consumers", { cardId: "vals" });
    expect(values["wanted"]).toEqual([region]);
    const deleting = await data(object, ana, "stores.consumers", {
      cardId: "shared",
      candidate: { key: "SMTP_PASS", value: null },
    });
    expect(deleting["consumers"]).toEqual([
      expect.objectContaining({ envKey: "MAIL", status: "missing" }),
      expect.objectContaining({ envKey: "AMB", status: "ambiguous" }),
    ]);
    // stores.check reads the stored env when the call names none.
    expect(statuses(await data(object, ana, "stores.check", { cardId: "web" }))).toMatchObject({
      MAIL: "valid/valid",
    });
  });
});

/** The recipe fields of `GET /api/state` for `who`; fails the test when the route does not answer 200. */
async function stateRecipes(object: string, who: Identity) {
  const response = await worker.fetch(
    new Request("https://kit.example.com/api/state", {
      headers: {
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: JSON.stringify({ ...who, passkeyApp: false }),
      },
    }),
    testEnv,
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { recipeNeeds: unknown; recipeCards?: string[]; storesRevision: string };
}

function requestChecks(object: string, who: Identity | null, cardIds: string[]) {
  return worker.fetch(
    new Request("https://kit.example.com/api/stores/checks", {
      method: "POST",
      body: JSON.stringify({ cardIds }),
      headers: {
        "content-type": "application/json",
        [TEST_OBJECT_HEADER]: object,
        ...(who && { [TEST_IDENTITY_HEADER]: JSON.stringify({ ...who, passkeyApp: false }) }),
      },
    }),
    testEnv,
  );
}

/** The key of an app may lie on the card of the app itself, and the recipe need not say so (issue 790). */
describe("a key on the card of the app itself", () => {
  const OWN = "own-card-secret";
  /** `seed`, with these secrets on the app card `web` too. */
  async function seedOwn(...keys: string[]) {
    const object = await seed();
    for (const key of keys)
      await data(object, ana, "secrets.set", { cardId: "web", key, value: OWN, preview: false });
    return object;
  }
  const secret = { kind: "secret" };
  const env = (object: string, who: Identity, input: object) =>
    data(object, who, "stores.env", { cardId: "web", given: { params: [], bagged: [] }, ...input });
  const repoWire = (sql: SqlStorage, ops: readonly string[]) =>
    putWire(sql, wire("w-shop-web", { targetKind: "card", targetId: "web", who: "repo:acme/shop", ops }));

  it("is the last place: every place that gives a key today still gives it", async () => {
    const object = await seedOwn("SMTP_PASS", "MAIL", "AMB", "DB", "PARAM", "BAG", "OWN", "KIND");
    await data(object, ana, "values.set", { cardId: "web", key: "PLAIN", value: "on-card", preview: false });
    await data(object, ana, "values.set", { cardId: "web", key: "LEVEL", value: "on-card", preview: false });
    await data(object, ana, "stores.set_bindings", {
      cardId: "web",
      bindings: { ...BINDINGS, pins: { AMB: "shared2" } },
    });
    const asked = {
      SMTP_PASS: { ...secret, from: "shared" },
      MAIL: secret,
      AMB: secret,
      DB: secret,
      PARAM: secret,
      LEVEL: { kind: "value", type: "string", default: "from-recipe" },
      OWN: secret,
      PLAIN: { kind: "value", type: "string" },
      KIND: { kind: "value", type: "string" },
      NOWHERE: secret,
    };
    const answer = await env(object, shop, { env: asked, given: { params: ["PARAM"], bagged: [] } });
    expect(answer["values"]).toEqual({
      SMTP_PASS: "smtp-secret-value", // from
      MAIL: "smtp-secret-value", // alias
      AMB: "amb-two-secret", // pin
      DB: "short", // convention
      OWN,
      PLAIN: "on-card",
    });
    expect(answer["secretKeys"]).toEqual(["SMTP_PASS", "MAIL", "AMB", "DB", "OWN"]);
    // The CLI has PARAM from its param and LEVEL from the recipe. A key of the other kind never stops a deploy.
    expect(answer).toMatchObject({ missing: ["PARAM", "LEVEL", "KIND", "NOWHERE"], problems: [] });
    expect(answer["reasons"]).toEqual({
      PARAM:
        "KITSHN_PARAM of the workflow gives it, so PARAM of web is not used: remove the parameter to take it from the card",
      LEVEL: "the default of the recipe wins over LEVEL of web: name the card with from, or drop the default",
      KIND: "KIND of web is a secret, and this key needs a value",
    });
    // A CLI from before this rule sends no `given`, so the card cannot win over a param that the CLI has.
    const before = await data(object, shop, "stores.env", { cardId: "web", env: { PARAM: secret } });
    expect(before).toEqual({ values: {}, secretKeys: [], missing: ["PARAM"], reasons: {}, problems: [] });
  });

  it("gives a preview no key of the card of the production app, and keeps preview override and false", async () => {
    const object = await seedOwn("TOKEN", "NAMED", "OVER", "OFF");
    // A preview value on the production card is no way around the rule.
    await data(object, ana, "secrets.set", { cardId: "web", key: "TOKEN", value: OWN, preview: true });
    const keys = {
      TOKEN: secret,
      OVER: { ...secret, preview: "override" },
      OFF: { ...secret, preview: "block" },
    };
    const refused = await op(object, shopPreview, "stores.env", { cardId: "web", env: keys });
    expect(refused.body.error?.message).toContain("can use only its own preview card, not web");
    await previewOfWeb(object);
    const answer = await env(object, shopPreview, { cardId: PREVIEW, env: keys });
    expect(answer["values"]).toEqual({});
    expect(answer["missing"]).toEqual(["TOKEN", "OVER"]);
    expect(JSON.stringify(answer)).not.toContain(OWN);
    // `from` is the way to share the key, with the rules that it has today.
    const named = await env(object, shopPreview, {
      cardId: PREVIEW,
      env: { NAMED: { ...secret, from: "web" }, OVER: { ...keys.OVER, from: "web" } },
    });
    expect(named["values"]).toEqual({ NAMED: OWN });
    expect(named["problems"]).toEqual([{ key: "OVER", message: "needs preview:OVER in web" }]);

    // The keys of its own card are for the preview.
    for (const key of ["TOKEN", "OVER", "OFF"])
      await data(object, ana, "secrets.set", { cardId: "web-pr-5", key, value: `pr-${key}`, preview: false });
    const own = await env(object, shopPreview, { cardId: "web-pr-5", env: keys });
    expect(own["values"]).toEqual({ TOKEN: "pr-TOKEN" });
    expect(own["problems"]).toEqual([{ key: "OVER", message: "needs preview:OVER in web-pr-5" }]);
  });

  it("gives no key to a caller that may deploy the app and may not read the key, and does not tell whether it exists", async () => {
    const object = await seedOwn("TOKEN", "SIBLING");
    const keys = { TOKEN: secret, NOWHERE: secret };
    // It may run `stores.env` and every deploy op of the card, and read one other key.
    await inDb(object, (sql) => {
      repoWire(sql, ["stores.*", "deploy.*", "compose.*", "secrets.read.SIBLING"]);
      // The stores of the Room, without the app card that is in it too.
      deleteWire(sql, "w-shop-stores");
      putWire(
        sql,
        wire("w-shop-store", { targetKind: "card", targetId: "web-secrets", who: "repo:acme/shop" }),
      );
    });
    const answer = await env(object, shop, { env: { ...keys, SIBLING: secret } });
    expect(answer).toMatchObject({ values: { SIBLING: OWN }, missing: ["TOKEN", "NOWHERE"], problems: [] });
    const reasons = answer["reasons"] as Record<string, string>;
    expect(reasons["TOKEN"]).toBe(
      "no store gives it, and to take it from web needs control for secrets.read.TOKEN there",
    );
    expect(reasons["NOWHERE"]).toBe(reasons["TOKEN"]!.replaceAll("TOKEN", "NOWHERE"));
    // `use` alone reads nothing either, and a viewer cannot ask for the values at all.
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-shop-web", {
          targetKind: "card",
          targetId: "web",
          who: "repo:acme/shop",
          level: "use",
        }),
      ),
    );
    const used = await env(object, shop, { env: keys });
    expect([used["values"], used["missing"]]).toEqual([{}, ["TOKEN", "NOWHERE"]]);
    expect(
      (await op(object, bob, "stores.env", { cardId: "web", env: keys, given: { params: [], bagged: [] } }))
        .body.error?.code,
    ).toBe("refused");
    // A viewer sees both keys as hidden, and neither one as missing.
    const bindings = { noConvention: true };
    const viewed = await data(object, bob, "stores.check", {
      cardId: "web",
      env: keys,
      bindings,
      given: { params: [], bagged: [] },
    });
    const [token, nowhere] = viewed["keys"] as Record<string, unknown>[];
    expect(token).toMatchObject({ status: "hidden", source: null });
    expect(JSON.stringify(nowhere)).toBe(JSON.stringify(token).replaceAll("TOKEN", "NOWHERE"));
    expect(viewed["blocksDeploy"]).toEqual([]);
  });

  /** A production deploy of the app `web`, which stores its recipe and the names of its params. */
  const save = (object: string, app: object, params: readonly string[] = []) =>
    data(object, shop, "deploy.recipe_save", {
      source: { commit: "abc", sha256: "f".repeat(64) },
      inputs: {
        zone: "example.com",
        zones: ["example.com"],
        repo: { owner: "acme", name: "shop", slug: "shop" },
      },
      apps: { app: { compose: { file: "compose.yml", hostname: "shop.example.com" }, ...app } },
      cards: { app: "web" },
      ...(params.length === 0 ? {} : { params }),
    });
  const NOT_USED =
    "KITSHN_TOKEN of the workflow gives it, so TOKEN of web is not used: remove the parameter to take it from the card";

  it("says on the map, in the check and on the page of the card that a param of the workflow wins", async () => {
    const object = await seedOwn("TOKEN");
    const keys = { TOKEN: secret, ALONE: secret, FROM: { ...secret, from: "shared", key: "NOPE" } };
    const given = { params: ["TOKEN", "ALONE", "FROM"], bagged: [] };
    await save(object, { env: keys }, given.params);
    const expected = [
      { key: "TOKEN", status: "given", source: null, message: NOT_USED, candidates: ["web"] },
      { key: "ALONE", status: "given", message: "KITSHN_ALONE of the workflow gives it", candidates: [] },
      { key: "FROM", status: "given", message: "KITSHN_FROM of the workflow gives it" },
    ];
    // The map knows the names of the last deploy. A deploy names its own.
    const map = await data(object, ana, "stores.check", { cardId: "web" });
    const batch = (await (await requestChecks(object, ana, ["web"])).json()) as Record<string, unknown>[];
    const cli = await data(object, ana, "stores.check", { cardId: "web", env: keys, given });
    for (const check of [map, batch[0]!, cli])
      expect(check).toMatchObject({ keys: expected, blocksDeploy: [], breaksPreviews: [] });
    expect((await data(object, ana, "stores.consumers", { cardId: "web" }))["consumers"]).toMatchObject([
      { envKey: "TOKEN", status: "given", message: NOT_USED },
    ]);
    // A new value for the key on the card is not used either, and the check of the typed value says so.
    const candidate = { storeId: "web", key: "TOKEN", value: "typed" };
    expect((await data(object, ana, "stores.check", { cardId: "web", candidate }))["keys"]).toMatchObject(
      expected,
    );

    // Without the param, the next deploy takes the card.
    await save(object, { env: keys });
    expect(statuses(await data(object, ana, "stores.check", { cardId: "web" }))).toMatchObject({
      TOKEN: "valid/missing",
    });
  });

  it("answers a check that does not say what the deploy has as before, with no word of the card", async () => {
    const object = await seedOwn("TOKEN");
    // The recipe is stored with a param, which must not leak into an env that the caller sends.
    await save(object, { env: { TOKEN: secret } }, ["TOKEN"]);
    const check = await data(object, ana, "stores.check", { cardId: "web", env: { TOKEN: secret } });
    expect(check["keys"]).toEqual([
      {
        key: "TOKEN",
        kind: "secret",
        constraint: "secret",
        status: "missing",
        previewStatus: "missing",
        message: "no store gives it",
        previewMessage: "no store gives it",
        source: null,
        candidates: [],
      },
    ]);
  });

  it("names no key of the card in the answer of a deploy that may not read it, also for a param", async () => {
    const object = await seedOwn("TOKEN");
    const asked = { env: { TOKEN: secret }, given: { params: ["TOKEN"], bagged: [] } };
    expect((await env(object, shop, asked))["reasons"]).toEqual({ TOKEN: NOT_USED });
    await inDb(object, (sql) => {
      // It may even list the names of the keys, but not read this one.
      repoWire(sql, ["stores.*", "secrets.list"]);
      deleteWire(sql, "w-shop-stores");
      putWire(
        sql,
        wire("w-shop-store", { targetKind: "card", targetId: "web-secrets", who: "repo:acme/shop" }),
      );
    });
    const answer = await env(object, shop, asked);
    expect([answer["missing"], answer["reasons"]]).toEqual([["TOKEN"], {}]);
  });

  it("keeps an optional key of a vault before the card in the check, as the deploy does", async () => {
    const object = await seedOwn("AMB", "OWN");
    const optional = { ...secret, optional: true };
    const keys = { AMB: optional, OWN: optional };
    await save(object, { env: keys, stores: ["shared"] });
    const map = await data(object, ana, "stores.check", { cardId: "web" });
    const given = { params: [], bagged: ["AMB"] };
    const cli = await data(object, ana, "stores.check", { cardId: "web", env: keys, given });
    for (const check of [map, cli])
      expect(check["keys"]).toMatchObject([
        { key: "AMB", status: "optional", source: null },
        { key: "OWN", status: "valid", source: { via: "own" } },
      ]);
  });

  it("is a source in stores.check and a reader in stores.consumers, never with the value", async () => {
    const object = await seedOwn("TOKEN");
    await save(object, { env: { TOKEN: secret, NEW: secret } });
    const check = await data(object, ana, "stores.check", { cardId: "web" });
    expect(check["keys"]).toMatchObject([
      { key: "TOKEN", status: "valid", source: { storeId: "web", storeKey: "TOKEN", via: "own" } },
      { key: "NEW", status: "missing", source: null },
    ]);
    expect(check["blocksDeploy"]).toEqual(["NEW"]);
    // The recipe makes no previews, so no key can break one.
    expect(check["breaksPreviews"]).toEqual([]);
    const consumers = await data(object, ana, "stores.consumers", { cardId: "web" });
    expect(consumers).toMatchObject({
      consumers: [{ cardId: "web", envKey: "TOKEN", storeKey: "TOKEN", via: "own", status: "valid" }],
      wanted: [{ cardId: "web", envKey: "NEW", kind: "secret" }],
      all: [],
    });
    expect(JSON.stringify([check, consumers])).not.toContain(OWN);

    // Before a save, the page checks the new key where the deploy will look for it, and a delete as a missing key.
    const candidate = (key: string, value: string | null) =>
      data(object, ana, "stores.check", { cardId: "web", candidate: { storeId: "web", key, value } });
    expect(statuses(await candidate("NEW", "typed"))).toMatchObject({ NEW: "valid/missing" });
    expect(statuses(await candidate("TOKEN", null))).toMatchObject({ TOKEN: "missing/missing" });

    // With previews, the check says that they do not get the key.
    await save(object, { env: { TOKEN: secret }, previews: {} });
    expect(await data(object, ana, "stores.check", { cardId: "web" })).toMatchObject({
      blocksDeploy: [],
      breaksPreviews: ["TOKEN"],
    });
    // An app that takes every key of its card is named as such, so no key of it counts as unused.
    await save(object, { secrets: true });
    expect(await data(object, ana, "stores.consumers", { cardId: "web" })).toEqual({
      consumers: [],
      wanted: [],
      all: [{ cardId: "web", appKey: "app" }],
    });
  });
});

describe("stored compiled recipes (K-803)", () => {
  const snapshot = (commit: string) => ({
    source: { commit, sha256: "a".repeat(64) },
    inputs: {
      zone: "example.com",
      zones: ["example.com"],
      repo: { owner: "acme", name: "shop", slug: "shop" },
    },
    apps: { app: { compose: { file: "compose.yml", hostname: "shop.example.com" } } },
    cards: { app: "web" },
  });

  it("refuses map checks without a known signed-in person", async () => {
    const object = await seed();
    for (const [who, status] of [
      [null, 401],
      [{ ...EVERYONE_IDENTITY }, 401],
      [{ verifier: "token", externalId: "unknown" }, 403],
      [shop, 403],
      [{ verifier: "person", externalId: "unknown@example.com" }, 403],
    ] as const) {
      const response = await requestChecks(object, who, ["web"]);
      expect(response.status, who?.verifier ?? "anonymous").toBe(status);
    }
  });

  it("bounds map checks before deduplicating card IDs", async () => {
    const object = await seed();
    const ids = Array.from({ length: 500 }, () => "web");
    expect((await requestChecks(object, ana, ids)).status).toBe(200);
    expect((await requestChecks(object, ana, [...ids, "web"])).status).toBe(400);
  });

  it("omits only the app with a corrupt sealed row from map checks", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (_, { storage }) => {
      const { sql } = storage;
      putCard(sql, card("healthy", { roomId: "team", capabilities: { workload: { driver: "compose" } } }));
      saveRecipe(storage, "777", "acme/shop", {
        ...snapshot("corrupt"),
        at: 1,
        apps: {
          web: { env: { DB: { kind: "secret" } } },
          healthy: { env: { MAX: { kind: "value", type: "int", from: "vals" } } },
        },
        cards: { web: "web", healthy: "healthy" },
      });
    });
    const good = await data(object, ana, "stores.check", { cardId: "healthy" });
    const before = await requestChecks(object, ana, ["web", "healthy"]);
    expect(await before.json()).toHaveLength(2);
    await inDb(object, (sql) => {
      sql.exec(`UPDATE "values" SET value='corrupt' WHERE card_id='web-secrets' AND key='DB'`);
    });
    const response = await requestChecks(object, ana, ["web", "healthy"]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([good]);
  });

  it("broadcasts recipe changes once for equivalent deployments and again after an env edit", async () => {
    const object = await seed();
    let changes = 0;
    await runInDurableObject(stub(object), (instance) => {
      const publish = instance.publish.bind(instance);
      instance.publish = (events) => {
        changes += events.filter(({ event }) => event.type === "recipe.changed").length;
        publish(events);
      };
    });
    const base = snapshot("one");
    await data(object, shop, "deploy.recipe_save", base);
    expect(changes).toBe(1);
    await data(object, shop, "deploy.recipe_save", snapshot("next-commit"));
    expect(changes).toBe(1);
    await data(object, shop, "deploy.recipe_save", {
      ...base,
      apps: { app: { ...base.apps.app, env: ENV } },
    });
    expect(changes).toBe(2);
  });

  it("refreshes the map when an unchanged recipe reclaims a card", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (_, { storage }) => {
      const original = { ...snapshot("one"), at: 1 };
      saveRecipe(storage, "777", "acme/shop", original);
      saveRecipe(storage, "888", "acme/other", { ...snapshot("other"), at: 2 });
      expect(saveRecipe(storage, "777", "acme/shop", { ...original, at: 3 }).mapChanged).toBe(true);
    });
  });

  it("checks stored envs in one passive map read and omits inaccessible, conditional and missing apps", async () => {
    const object = await seed();
    const cardIds = ["web", "private-app", "protected", "approval", "missing", "web"];
    await inDb(object, (sql) => {
      for (const id of ["private-app", "protected", "approval"]) {
        putCard(sql, card(id, { roomId: "team", capabilities: { workload: { driver: "compose" } } }));
        putWire(sql, wire("deploy-" + id, { targetKind: "card", targetId: id, who: "repo:acme/shop" }));
        if (id !== "private-app")
          putWire(
            sql,
            wire("bob-" + id, {
              targetKind: "card",
              targetId: id,
              who: "bob",
              level: "view",
              needsPasskey: id === "protected",
              asks: id === "approval" ? "approvers" : null,
            }),
          );
      }
    });
    const base = snapshot("batch");
    const apps = Object.fromEntries(
      cardIds.slice(0, 4).map((id) => [
        id,
        {
          compose: { file: "compose.yml", hostname: id + ".example.com" },
          env: id === "web" ? ENV : { PRIVATE_KEY: { kind: "secret", from: "shared" } },
        },
      ]),
    );
    await data(object, shop, "deploy.recipe_save", {
      ...base,
      apps,
      cards: Object.fromEntries(Object.keys(apps).map((id) => [id, id])),
    });
    await data(object, ana, "stores.set_bindings", { cardId: "web", bindings: BINDINGS });
    const batch = async (who: Identity) => {
      const response = await requestChecks(object, who, cardIds);
      expect(response.status).toBe(200);
      return await response.json();
    };
    const individual = () =>
      Promise.all(Object.keys(apps).map((cardId) => data(object, ana, "stores.check", { cardId })));
    expect(await batch(ana)).toEqual(await individual());
    expect(await batch(bob)).toEqual([await data(object, bob, "stores.check", { cardId: "web" })]);
    expect(await batch(eve)).toEqual([]);
    const revision = async () => (await stateRecipes(object, ana)).storesRevision;
    const before = await revision();
    await inDb(object, (sql) => {
      putRoom(sql, { id: "extra", name: "Unrelated", parentRoomId: null });
      putCard(sql, card("unrelated", { roomId: "extra" }));
      putWire(sql, wire("other", { targetKind: "card", targetId: "unrelated", who: "bob" }));
    });
    expect(await revision()).toBe(before);
    const bobBefore = (await stateRecipes(object, bob)).storesRevision;
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("bob-values", { targetKind: "card", targetId: "vals", who: "bob", ops: ["values.read.MAX"] }),
      ),
    );
    expect((await stateRecipes(object, bob)).storesRevision).not.toBe(bobBefore);
    expect(await revision()).toBe(before);
    await data(object, ana, "secrets.set", {
      cardId: "web-secrets",
      key: "PREV",
      value: "test-override",
      preview: true,
    });
    const after = await revision();
    expect(after).not.toBe(before);
    await data(object, ana, "values.delete", { cardId: "vals", key: "MAX", preview: false });
    expect(await revision()).not.toBe(after);
    const checks = await batch(ana);
    expect(checks).toEqual(await individual());
    for (const value of [...SECRETS, "test-override"]) expect(JSON.stringify(checks)).not.toContain(value);
  });

  it.each([true, false])(
    "leaves a reassigned card with its new repo (sibling declared: %s)",
    async (keep) => {
      const object = await seed();
      const base = snapshot("old");
      const apps = { ...base.apps, docs: { file: { path: "docs.html" } } };
      await runInDurableObject(stub(object), (_, { storage }) => {
        saveRecipe(storage, "777", "acme/shop", {
          ...base,
          apps,
          cards: { app: "web", docs: "shared" },
          at: 1,
        });
        saveRecipe(storage, "888", "acme/other", { ...base, cards: { app: "shared" }, at: 2 });
      });
      await data(object, shop, "deploy.recipe_save", { ...base, apps: keep ? apps : base.apps });
      expect(await data(object, ana, "deploy.recipe_read", { cardId: "shared" })).toMatchObject({
        repoId: "888",
      });
      expect(await inDb(object, (sql) => recipeByRepoId(sql, "777")?.current.cards)).toEqual({ app: "web" });
    },
  );

  it("asks an owner whose Wire needs a passkey for it, instead of hiding the recipe or refusing the keys", async () => {
    const object = await seed();
    await data(object, shop, "deploy.recipe_save", snapshot("one"));
    await data(object, ana, "secrets.set", {
      cardId: "web-secrets",
      key: "TOKEN",
      value: "x",
      preview: false,
    });
    await inDb(object, (sql) =>
      putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID, needsPasskey: true })),
    );
    for (const [name, input] of [
      ["deploy.recipe_read", { cardId: "web" }],
      ["secrets.list", { cardId: "web-secrets" }],
    ] as const) {
      const plain = await op(object, ana, name, input);
      expect([name, plain.status, plain.body.error?.code]).toEqual([name, 403, "passkey"]);
      expect((await op(object, ana, name, input, undefined, true)).body.ok).toBe(true);
      // Someone whom a passkey does not help learns no more than before.
      expect(["not-found", "refused"]).toContain((await op(object, eve, name, input)).body.error?.code);
    }
  });

  it("skips unchanged indexes and rolls back a failed card replacement", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (_, { storage }) => {
      const save = (at: number, id: string) =>
        saveRecipe(storage, "777", "acme/shop", {
          ...snapshot(`commit-${at}`),
          at,
          cards: { app: id },
        });
      save(1, "web");
      storage.sql.exec(`CREATE TRIGGER stop_index BEFORE INSERT ON plugin_kv
        WHEN NEW.plugin_kind = '${RECIPE_CARD_KIND}' BEGIN SELECT RAISE(ABORT, 'index interrupted'); END`);
      save(2, "web");
      expect(() => save(3, "docs")).toThrow(/index interrupted/);
    });
    expect(await data(object, ana, "deploy.recipe_read", { cardId: "web" })).toMatchObject({
      current: { at: 2, cards: { app: "web" } },
      previous: { at: 1 },
    });
  });

  it("checks bytes before card requirements and recipe validation", async () => {
    const object = await seed();
    const result = await op(object, shop, "deploy.recipe_save", {
      ...snapshot("é".repeat(131072)),
      apps: { Bad: {} },
      cards: { Bad: "shared" },
    });
    expect(result.body.error?.message).toContain("262144 bytes");
  });

  it("rejects an oversized merged snapshot without rotating history", async () => {
    const object = await seed();
    const base = snapshot("");
    const apps = { ...base.apps, docs: { file: { path: "docs.html" } } };
    await runInDurableObject(stub(object), (_, { storage }) =>
      saveRecipe(storage, "777", "acme/shop", {
        ...base,
        apps,
        cards: { docs: "a".repeat(80) },
        at: 1,
      }),
    );
    const input = { ...base, apps };
    const commit = "x".repeat(262144 - JSON.stringify(input).length - 40);
    const result = await op(object, shop, "deploy.recipe_save", {
      ...input,
      source: { ...base.source, commit },
    });
    expect(result.body.error?.message).toContain("262144 bytes");
    expect(await inDb(object, (sql) => recipeByRepoId(sql, "777")?.current.at)).toBe(1);
  });

  it("checks control of every card in a large recipe and keeps sibling mappings", async () => {
    const object = await seed();
    const keys = Array.from({ length: 32 }, (_, i) => `page-${i}`);
    await inDb(object, (sql) => {
      for (const id of keys) {
        putCard(sql, card(id, { roomId: "team", capabilities: { workload: { driver: "site" } } }));
        putWire(sql, wire(`w-shop-${id}`, { targetKind: "card", targetId: id, who: "repo:acme/shop" }));
      }
    });
    const apps = Object.fromEntries(keys.map((key) => [key, { file: { path: `${key}/index.html` } }]));
    const cards = Object.fromEntries(keys.map((key) => [key, key]));
    const input = { ...snapshot("many"), apps, cards };
    const denied = await op(object, shop, "deploy.recipe_save", {
      ...input,
      cards: { ...cards, "page-31": "shared" },
    });
    expect(denied.status).toBe(403);
    await data(object, shop, "deploy.recipe_save", input);
    await data(object, shop, "deploy.recipe_save", { ...input, cards: { "page-2": "page-2" } });
    expect(await data(object, ana, "deploy.recipe_read", { cardId: "page-31" })).toMatchObject({
      current: { cards },
    });
  });

  it("stores a production recipe with the one before it, never a preview's, and shows it only to who sees its cards", async () => {
    const object = await seed();
    const fromPreview = await op(object, shopPreview, "deploy.recipe_save", snapshot("pr"));
    expect([fromPreview.status, fromPreview.body.error?.code]).toEqual([403, "refused"]);
    expect(await data(object, shop, "deploy.recipe_save", snapshot("one"))).toEqual({
      repoId: "777",
      replaced: false,
    });
    expect(await data(object, shop, "deploy.recipe_save", snapshot("two"))).toEqual({
      repoId: "777",
      replaced: true,
    });
    const byCard = await data(object, bob, "deploy.recipe_read", { cardId: "web" });
    expect(byCard).toMatchObject({
      repoId: "777",
      repo: "acme/shop",
      current: { source: { commit: "two" }, cards: { app: "web" } },
      previous: { source: { commit: "one" } },
    });
    expect(await data(object, ana, "deploy.recipe_read", { repo: "ACME/shop" })).toMatchObject({
      repoId: "777",
    });
    expect(await data(object, ana, "deploy.recipe_list", {})).toMatchObject({
      recipes: [{ repoId: "777", repo: "acme/shop", commit: "two" }],
    });
    expect((await op(object, eve, "deploy.recipe_read", { repoId: "777" })).body.error?.code).toBe(
      "not-found",
    );
    expect(await data(object, eve, "deploy.recipe_list", {})).toEqual({ recipes: [] });
    // A deploy of one app keeps the cards of the other apps of the recipe.
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("docs", {
          roomId: "team",
          capabilities: { workload: { driver: "site" } },
        }),
      ),
    );
    await inDb(object, (sql) =>
      putWire(sql, wire("w-shop-docs", { targetKind: "card", targetId: "docs", who: "repo:acme/shop" })),
    );
    const both = {
      ...snapshot("three"),
      apps: {
        app: {
          ...snapshot("three").apps.app,
          suggest: { wires: [{ who: { kind: "email", email: "c@x.io" }, level: "view" }] },
        },
        docs: { file: { path: "a.html" } },
      },
    };
    await data(object, shop, "deploy.recipe_save", { ...both, cards: { docs: "docs" } });
    expect(await data(object, ana, "deploy.recipe_read", { cardId: "web" })).toMatchObject({
      current: { cards: { app: "web", docs: "docs" } },
    });
    // bob sees only web: the sibling app docs and every suggest stay out of both snapshots.
    const viewer = await data(object, bob, "deploy.recipe_read", { cardId: "web" });
    expect(viewer).toMatchObject({ current: { cards: { app: "web" } }, previous: { cards: { app: "web" } } });
    const viewerSnapshots = [viewer["current"], viewer["previous"]] as { apps: object; cards: object }[];
    for (const each of viewerSnapshots) {
      expect(Object.keys(each.cards)).toEqual(["app"]);
      expect(Object.keys(each.apps)).toEqual(["app"]);
    }
    expect(JSON.stringify(viewer)).not.toContain("c@x.io");
    expect(await data(object, bob, "deploy.recipe_list", {})).toMatchObject({
      recipes: [{ cards: { app: "web" } }],
    });
    // A visitor with no login reads no recipe, not even of an app that everyone views.
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-everyone-web", { targetKind: "card", targetId: "web", who: "everyone", level: "view" }),
      ),
    );
    expect((await publicOp(object, "deploy.recipe_read", { cardId: "web" })).body.error?.code).toBe(
      "refused",
    );
    expect((await publicOp(object, "deploy.recipe_list", {})).body.data).toEqual({ recipes: [] });
    const invalid = await op(object, shop, "deploy.recipe_save", { ...snapshot("x"), apps: { Bad: {} } });
    expect(invalid.body.error?.code).toBe("invalid");
  });

  it("keeps no subscriptions in a stored recipe and shows none of one stored before (K-2111)", async () => {
    const object = await seed();
    const subscriptions = {
      onEnd: {
        on: "job.ended",
        where: {},
        runOn: "mac",
        handler: { kind: "command", run: "echo the-command" },
      },
    };
    const withSubscriptions = (commit: string) => {
      const base = snapshot(commit);
      return { ...base, apps: { app: { ...base.apps.app, subscriptions } } };
    };
    // A snapshot that a deploy stored before the server stripped them.
    await runInDurableObject(stub(object), (_, state) =>
      saveRecipe(state.storage, "777", "acme/shop", { ...withSubscriptions("old"), at: 1 }),
    );
    const saved = await op(object, shop, "deploy.recipe_save", withSubscriptions("new"));
    expect(saved.body.ok, JSON.stringify(saved.body)).toBe(true);
    const stored = await runInDurableObject(stub(object), (_, state) =>
      JSON.stringify(recipeByRepoId(state.storage.sql, "777")?.current),
    );
    expect(stored).not.toContain("the-command");
    const read = await data(object, ana, "deploy.recipe_read", { cardId: "web" });
    expect(read).toMatchObject({
      current: { source: { commit: "new" } },
      previous: { source: { commit: "old" } },
    });
    expect(JSON.stringify(read)).not.toContain("the-command");
    expect(JSON.stringify(read)).not.toContain("subscriptions");
  });
  it("hands the needs between cards to /api/state, only where the viewer sees both cards", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      for (const id of ["docs", "api"]) {
        putCard(sql, card(id, { roomId: "team", capabilities: { workload: { driver: "compose" } } }));
        putWire(sql, wire(`w-shop-${id}`, { targetKind: "card", targetId: id, who: "repo:acme/shop" }));
      }
    });
    const app = snapshot("one").apps.app;
    await data(object, shop, "deploy.recipe_save", {
      ...snapshot("one"),
      apps: { app: { ...app, needs: { apps: ["docs", "api", "later"] } }, docs: app, api: app, later: app },
      cards: { app: "web", docs: "docs", api: "api" },
    });
    await inDb(object, (sql) =>
      putCard(
        sql,
        card("web-pr-5", {
          roomId: "team",
          capabilities: { workload: { driver: "compose" } },
          links: [{ relation: "preview_of", toCardId: "web", config: { pr: 5, headRef: "feature" } }],
        }),
      ),
    );
    const needsOf = async (who: Identity) => (await stateRecipes(object, who)).recipeNeeds;
    expect((await stateRecipes(object, ana)).recipeCards?.sort()).toEqual(["api", "docs", "web", "web-pr-5"]);
    expect((await stateRecipes(object, bob)).recipeCards).toEqual(["web"]);
    // `later` has no card yet, so it draws no pair.
    expect(await needsOf(ana)).toEqual({ web: ["docs", "api"] });
    // bob views web only: a pair with a card that bob does not see stays out.
    expect(await needsOf(bob)).toEqual({});
    await inDb(object, (sql) =>
      putWire(sql, wire("w-bob-docs", { targetKind: "card", targetId: "docs", who: "bob", level: "view" })),
    );
    expect(await needsOf(bob)).toEqual({ web: ["docs"] });
  });
  it("reads card ids that name Object.prototype keys as plain ids in the needs of /api/state", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      putCard(
        sql,
        card("constructor", { roomId: "team", capabilities: { workload: { driver: "compose" } } }),
      );
      putWire(
        sql,
        wire("w-shop-ctor", { targetKind: "card", targetId: "constructor", who: "repo:acme/shop" }),
      );
    });
    const app = snapshot("one").apps.app;
    await data(object, shop, "deploy.recipe_save", {
      ...snapshot("one"),
      // A lookup on a plain object finds Object.prototype.constructor before the card id `constructor` is stored.
      apps: { app, constructor: { ...app, needs: { apps: ["app"] } } },
      cards: { app: "web", constructor: "constructor" },
    });
    expect((await stateRecipes(object, ana)).recipeNeeds).toEqual({ constructor: ["web"] });
  });
});

describe("reserved plugin names", () => {
  it("reserves every plugin of the Worker, so no external plugin or recipe takes its name", async () => {
    const object = await seed();
    const listed = await data(object, ana, "plugins.list", {});
    const names = (listed["edgePlugins"] as { name: string }[])
      .map((plugin) => plugin.name)
      .filter((name) => name !== "kernel");
    expect(names.length).toBeGreaterThan(3);
    for (const name of names)
      expect([name, pluginNameProblem(name, KERNEL_NAMESPACES)]).toEqual([name, expect.any(String)]);
    for (const name of [
      ...BUILT_IN_PLUGINS,
      "exec",
      "github",
      "localhost",
      "device",
      "kitshn",
      "service",
      "routes",
    ])
      expect(RECIPE_RESERVED_NAMES.has(name)).toBe(true);
    expect(pluginNameProblem("kitshn-support", KERNEL_NAMESPACES)).toBeNull();
  });
});

describe("deploy.context", () => {
  it("names the zones, owners, and only the Rooms, sets and store keys that the caller sees, never a value", async () => {
    const object = await seed();
    const owner = await data(object, ana, "deploy.context", {});
    expect(owner).toMatchObject({ zone: "example.com", zones: ["example.com"], trustedOwners: ["7"] });
    expect((owner["rooms"] as { name: string }[]).map((room) => room.name)).toEqual(
      expect.arrayContaining(["Deployments", "owner", "team"]),
    );
    expect(owner["members"]).toEqual(
      expect.arrayContaining([
        { id: "everyone", name: "everyone" },
        { id: "family", name: "Family" },
      ]),
    );
    expect(owner["stores"]).toMatchObject({
      shared: { title: "shared", secrets: ["AMB", "SMTP_PASS"], values: [] },
    });
    for (const secret of SECRETS) expect(JSON.stringify(owner)).not.toContain(secret);
    const viewer = await data(object, bob, "deploy.context", {});
    expect(viewer["stores"]).toEqual({});
    expect(viewer["members"]).toEqual([{ id: "everyone", name: "everyone" }]);
    // Another domain is named only to whoever sees its card, or a card with an address in it.
    await runInDurableObject(stub(object), (instance, state) => {
      instance.zoneNames = ["example.com", "other.org"];
      syncZoneCards(state.storage.sql, ["example.com", "other.org"]);
    });
    const zonesOf = async (who: Parameters<typeof data>[1]) =>
      (await data(object, who, "deploy.context", {}))["zones"];
    expect(await zonesOf(ana)).toEqual(["example.com", "other.org"]);
    expect(await zonesOf(bob)).toEqual(["example.com"]);
    await inDb(object, (sql) => {
      putCard(
        sql,
        card("blog", { capabilities: { workload: { driver: "site", hostname: "blog.other.org" } } }),
      );
      putWire(sql, wire("bob-blog", { targetKind: "card", targetId: "blog", who: "bob", level: "view" }));
    });
    expect(await zonesOf(bob)).toEqual(["example.com", "other.org"]);
    // The trusted owners and zones are not for a visitor with no login.
    expect((await publicOp(object, "deploy.context", {})).body.error?.code).toBe("refused");
  });
});

describe("the suggest of a first deploy (K-819)", () => {
  const input = {
    key: "app",
    driver: "cf-worker",
    hostnames: ["shop.example.com"],
    suggest: {
      room: "Apps",
      wires: [
        { who: { kind: "everyone" }, level: "view" },
        { who: { kind: "email", email: "Carol@Example.com" }, level: "use", expiresIn: "7d" },
        { who: { kind: "member", name: "Family" }, level: "view", needsPasskey: true },
        { who: { kind: "member", name: "Nobody" }, level: "view" },
      ],
    },
    envSummary: [{ key: "DB", kind: "secret", optional: false }],
  };
  const approve = (askId: string, extra: Record<string, unknown>) => ({
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
    ...extra,
  });
  const shopCard = "app-shop-777-prod";

  it("asks with a missing Room as the default to create, and makes the approved Room, Members, card and Wires together", async () => {
    const object = await seed();
    await inDb(object, (sql) => putRoom(sql, { id: "nested", name: "Nested", parentRoomId: "team" }));
    const asked = await op(object, shop, "deploy.ensure_card", input);
    expect(asked.status).toBe(202);
    const askId = asked.body.askId!;
    const view = await askView(object, ana, askId);
    expect(view.deploy).toMatchObject({
      roomId: "deployments",
      missingRoom: "Apps",
      envSummary: [{ key: "DB", kind: "secret", optional: false }],
      wires: [
        { label: "everyone", memberId: "everyone", skipped: null },
        {
          label: "carol@example.com",
          memberId: null,
          create: { verifier: "person", externalId: "carol@example.com" },
        },
        { label: "Family", memberId: "family", needsPasskey: true, skipped: null },
        { label: "Nobody", memberId: null, skipped: "no Member named Nobody" },
      ],
    });
    expect(view.deploy!["rooms"]).toContainEqual(
      expect.objectContaining({ id: "nested", parentRoomId: "team" }),
    );
    // The repo that asks learns no names of the map.
    expect((await askView(object, shop, askId)).deploy).toMatchObject({ rooms: [], members: [] });

    // Each part on its own: a new Room, the everyone Wire dropped, the new person kept, and a Wire of the approver's own.
    const wires = [
      {
        who: { create: { verifier: "person", externalId: "carol@example.com" } },
        level: "use",
        ops: null,
        needsPasskey: false,
        asks: null,
        expiresIn: "7d",
      },
      {
        who: { memberId: "bob" },
        level: "control",
        ops: ["cf-app.logs"],
        needsPasskey: false,
        asks: "ana",
        expiresIn: null,
      },
    ];
    const timed = await op(object, ana, "ask.answer", {
      ...approve(askId, { room: { create: "Apps" }, wires }),
      duration: "1h",
    });
    expect(timed.body.error?.message).toContain("approve it once");
    expect(
      (await op(object, ana, "ask.answer", approve(askId, { room: { create: "Apps" }, wires }))).body.ok,
    ).toBe(true);

    const created = await data(object, shop, "deploy.ensure_card", input);
    expect(created).toMatchObject({
      cardId: shopCard,
      created: true,
      skipped: ["the Wire for Nobody: no Member named Nobody"],
    });
    await inDb(object, (sql) => {
      const card = getCard(sql, shopCard)!;
      expect(getRoom(sql, card.roomId)?.name).toBe("Apps");
      expect(created["roomId"]).toBe(card.roomId);
      const graph = loadGraph(sql);
      const carol = findLeaf(graph, "person", "carol@example.com");
      expect(carol).not.toBeNull();
      const onCard = [...graph.wires.values()].filter((each) => each.targetId === shopCard);
      const wires = onCard.map((each) => [each.who, each.level, each.ops, each.asks, each.endsAt === null]);
      expect(wires).toHaveLength(3);
      expect(wires).toEqual(
        expect.arrayContaining([
          ["bob", "control", ["cf-app.logs"], "ana", true],
          [carol, "use", null, null, false],
          ["repo:acme/shop", "control", null, null, true],
        ]),
      );
    });
    const read = await data(object, ana, "ask.read", { askId });
    expect(read).toMatchObject({ grants: { wireIds: expect.arrayContaining([expect.any(String)]) } });
    expect((read["grants"] as { wireIds: string[] }).wireIds).toHaveLength(3);
    expect(await data(object, ana, "ask.answer", { askId, answer: "revoke" })).toMatchObject({
      grants: { active: [], revoked: true },
    });
    await inDb(object, (sql) => {
      expect(getCard(sql, shopCard)).not.toBeNull();
      expect([...loadGraph(sql).wires.values()].filter((w) => w.targetId === shopCard)).toEqual([]);
    });
  });

  it("puts the card in an existing Room that the approver picks, with no Wires when the approver keeps none", async () => {
    const object = await seed();
    const asked = await op(object, shop, "deploy.ensure_card", input);
    const askId = asked.body.askId!;
    expect(
      (await op(object, ana, "ask.answer", approve(askId, { room: { roomId: "team" }, wires: [] }))).body.ok,
    ).toBe(true);
    const created = await data(object, shop, "deploy.ensure_card", input);
    expect(created).toMatchObject({ created: true, roomId: "team" });
    await inDb(object, (sql) => {
      expect(getRoom(sql, "team")).not.toBeNull();
      const wires = [...loadGraph(sql).wires.values()].filter((each) => each.targetId === shopCard);
      expect(wires.map((each) => each.who)).toEqual(["repo:acme/shop"]);
    });
  });

  it("requires fresh consent when an approved Member or approver disappears", async () => {
    const object = await seed();
    const askId = (await op(object, shop, "deploy.ensure_card", input)).body.askId!;
    const approved = (who: Record<string, unknown>, asks: string | null) => ({
      who,
      level: "view",
      ops: null,
      needsPasskey: false,
      asks,
      expiresIn: null,
    });
    const wires = [
      approved({ memberId: "bob" }, null),
      approved({ create: { verifier: "person", externalId: "carol@example.com" } }, "family"),
      approved({ memberId: "eve" }, null),
    ];
    expect(
      (await op(object, ana, "ask.answer", approve(askId, { room: { roomId: "team" }, wires }))).body.ok,
    ).toBe(true);
    // No Wire names bob or Family as approver yet, so member.delete lets both go between the approval and the deploy.
    for (const memberId of ["bob", "family"])
      expect((await op(object, ana, "member.delete", { memberId })).body.ok).toBe(true);

    const retry = await op(object, shop, "deploy.ensure_card", input);
    expect(retry.status).toBe(202);
    expect(retry.body.askId).not.toBe(askId);
    expect(await inDb(object, (sql) => getCard(sql, shopCard))).toBeNull();
  });

  it("asks again when the approved Room is deleted before the deploy replays", async () => {
    const object = await seed();
    const made = await data(object, ana, "room.create", { name: "Spare", parentRoomId: null });
    const spareId = made["roomId"] as string;
    const askId = (await op(object, shop, "deploy.ensure_card", input)).body.askId!;
    expect(
      (await op(object, ana, "ask.answer", approve(askId, { room: { roomId: spareId }, wires: [] }))).body.ok,
    ).toBe(true);
    expect((await op(object, ana, "room.delete", { roomId: spareId })).body.ok).toBe(true);

    const replay = await op(object, shop, "deploy.ensure_card", input);
    expect(replay.status).toBe(202);
    expect(replay.body.askId).not.toBe(askId);
  });

  it("refuses room and wires on an Ask that is no first deploy, and a Wire for a Member that does not exist", async () => {
    const object = await seed();
    const asked = await op(object, shop, "deploy.ensure_card", input);
    const bad = await op(object, ana, "ask.answer", {
      ...approve(asked.body.askId!, {
        wires: [
          {
            who: { memberId: "ghost" },
            level: "view",
            ops: null,
            needsPasskey: false,
            asks: null,
            expiresIn: null,
          },
        ],
      }),
    });
    expect(bad.body.error).toMatchObject({ code: "invalid", message: "No Member ghost." });
  });

  it("without an Ask, puts the card in the default Room when the caller may not create one, and says so", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-shop-deploy", { targetId: "deployments", who: "repo:acme/shop" })),
    );
    const created = await data(object, shop, "deploy.ensure_card", input);
    expect(created).toMatchObject({ created: true, roomId: "deployments" });
    expect(created["skipped"]).toEqual([
      "the Wire for Nobody: no Member named Nobody",
      'the new Room "Apps": it needs control on kitshn, so the card went to Deployments',
      "the Wire for carol@example.com: a new Member needs control on kitshn",
    ]);
    await inDb(object, (sql) => {
      const whos = [...loadGraph(sql).wires.values()]
        .filter((each) => each.targetId === shopCard)
        .map((each) => each.who);
      expect(whos.sort()).toEqual(["everyone", "family", "repo:acme/shop"]);
    });
  });

  it("places a site() card on place-edge with its hostnames, and its preview with it", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-shop-deploy", { targetId: "deployments", who: "repo:acme/shop" })),
    );
    const site = { key: "app", driver: "site", hostnames: ["shop.example.com", "www.shop.example.com"] };
    expect(await data(object, shop, "deploy.ensure_card", site)).toMatchObject({
      cardId: "app-shop-777-prod",
      created: true,
      placeId: "place-edge",
    });
    await data(object, shopPreview, "deploy.preview_ensure", {
      cardId: shopCard,
      pr: 5,
      hostname: "shop-pr-5.example.com",
      suggest: null,
    });
    await inDb(object, (sql) => {
      const prod = getCard(sql, shopCard)!;
      expect(prod.placeId).toBe("place-edge");
      expect(prod.capabilities.workload?.config).toMatchObject({
        driver: "site",
        address: "shop.example.com",
        hostnames: ["shop.example.com", "www.shop.example.com"],
      });
      expect(prod.capabilities.workload?.config).not.toHaveProperty("script");
      const preview = getCard(sql, "app-shop-777-pr-5")!;
      expect(preview.placeId).toBe("place-edge");
      expect(preview.capabilities.workload?.config).toMatchObject({
        driver: "site",
        hostnames: ["shop-pr-5.example.com"],
      });
      // Site activation records the same repo and app key on the preview and its parent.
      const workload = preview.capabilities.workload!;
      putCard(sql, {
        ...preview,
        capabilities: {
          workload: { ...workload, config: { ...workload.config, repoId: "777", appKey: "app" } },
        },
      });
    });
    for (const caller of [shopPreview, shop]) {
      expect(await data(object, caller, "deploy.ensure_card", site)).toMatchObject({
        cardId: shopCard,
        created: false,
      });
    }
  });

  it("keeps a preview of an app that does not open to everyone closed, whatever it suggests", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-shop-deploy", { targetId: "deployments", who: "repo:acme/shop" })),
    );
    await data(object, shop, "deploy.ensure_card", { ...input, suggest: { room: "Deployments" } });
    await inDb(object, (sql) =>
      putWire(sql, wire("w-team-everyone", { targetId: "team", who: "everyone", level: "view" })),
    );
    const preview = await data(object, shopPreview, "deploy.preview_ensure", {
      cardId: shopCard,
      pr: 5,
      hostname: "shop-pr-5.example.com",
      suggest: { room: "team", wires: [{ who: { kind: "everyone" }, level: "view" }] },
    });
    expect(preview["skipped"]).toEqual([
      "the Room team: it gives everyone more than the app does",
      "the Wire for everyone: it gives everyone more than the app does",
    ]);
    await inDb(object, (sql) => {
      const card = getCard(sql, "app-shop-777-pr-5")!;
      expect(card.roomId).toBe("private");
      const whos = [...loadGraph(sql).wires.values()]
        .filter((each) => each.targetId === card.id)
        .map((each) => each.who);
      expect(whos).not.toContain("everyone");
    });
  });

  it("gives everyone on a preview no more than the app gives them, also through a set that holds everyone", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putWire(sql, wire("w-shop-deploy", { targetId: "deployments", who: "repo:acme/shop" })),
    );
    await data(object, shop, "deploy.ensure_card", { ...input, suggest: { room: "Deployments" } });
    await inDb(object, (sql) => {
      // The app opens to everyone at view; team gives everyone control; the set Fans holds everyone.
      putWire(
        sql,
        wire("w-everyone-app", { targetKind: "card", targetId: shopCard, who: "everyone", level: "view" }),
      );
      putWire(sql, wire("w-team-everyone", { targetId: "team", who: "everyone", level: "control" }));
      putMember(sql, { id: "fans", kind: "set", body: { name: "Fans" } });
      addMemberEdge(sql, "fans", "everyone");
    });
    const preview = await data(object, shopPreview, "deploy.preview_ensure", {
      cardId: shopCard,
      pr: 5,
      hostname: "shop-pr-5.example.com",
      suggest: {
        room: "team",
        wires: [
          { who: { kind: "member", name: "Fans" }, level: "control" },
          { who: { kind: "everyone" }, level: "use" },
          { who: { kind: "member", name: "Fans" }, level: "view" },
        ],
      },
    });
    expect(preview["skipped"]).toEqual([
      "the Room team: it gives everyone more than the app does",
      "the Wire for Fans: it gives everyone more than the app does",
      "the Wire for everyone: it gives everyone more than the app does",
    ]);
    await inDb(object, (sql) => {
      const card = getCard(sql, "app-shop-777-pr-5")!;
      expect(card.roomId).toBe("private");
      const given = [...loadGraph(sql).wires.values()]
        .filter((each) => each.targetId === card.id && each.who !== "repo:acme/shop")
        .map((each) => [each.who, each.level]);
      expect(given).toEqual([["fans", "view"]]);
    });
  });

  it("refuses an approver who may not create Rooms or Members, or who gives a Wire above what it holds", async () => {
    const object = await seed();
    await inDb(object, (sql) => {
      addMemberEdge(sql, "approvers", "eve");
      // eve may approve deploys anywhere, and do nothing else.
      putWire(sql, wire("w-eve", { targetId: KITSHN_ROOM_ID, who: "eve", ops: ["deploy.ensure_card"] }));
    });
    const askId = (await op(object, shop, "deploy.ensure_card", input)).body.askId!;
    // A Wire that eve holds, so only the new Member stops it.
    const carol = {
      who: { create: { verifier: "person", externalId: "carol@example.com" } },
      level: "control",
      ops: ["deploy.ensure_card"],
      needsPasskey: false,
      asks: null,
      expiresIn: null,
    };
    const lacks = "You can't approve more than your own access allows.";
    const tries: [Record<string, unknown>, string][] = [
      [{ room: { create: "Apps" }, wires: [] }, lacks],
      // With no room, the approval creates the missing Room that the Ask suggests.
      [{ wires: [] }, lacks],
      [{ room: { roomId: "team" }, wires: [carol] }, lacks],
      // With no wires, the suggested Wires (everyone and Family, with no ops) need what eve does not hold.
      [{ room: { roomId: "team" } }, "The share for Everyone would give more access than you have."],
    ];
    for (const [extra, message] of tries) {
      const answer = await op(object, eve, "ask.answer", approve(askId, extra));
      expect([extra, answer.body.error?.code, answer.body.error?.message]).toEqual([
        extra,
        "refused",
        expect.stringContaining(message),
      ]);
    }
    const plain = await op(
      object,
      eve,
      "ask.answer",
      approve(askId, { room: { roomId: "team" }, wires: [] }),
    );
    expect(plain.body.ok).toBe(true);
    expect(await data(object, shop, "deploy.ensure_card", input)).toMatchObject({
      created: true,
      roomId: "team",
    });
  });

  it("makes one Member for two Wires to one new person, and keeps the Members and Room that the approver saw", async () => {
    const object = await seed();
    const askId = (await op(object, shop, "deploy.ensure_card", input)).body.askId!;
    const carol = (level: string, ops: string[] | null) => ({
      who: { create: { verifier: "person", externalId: "Carol@example.com" } },
      level,
      ops,
      needsPasskey: false,
      asks: null,
      expiresIn: null,
    });
    const timed = await op(object, ana, "ask.answer", { ...approve(askId, {}), duration: "1h" });
    expect(timed.body.error?.message).toContain("approve it once");
    expect(
      (
        await op(
          object,
          ana,
          "ask.answer",
          approve(askId, { wires: [carol("view", null), carol("control", ["cf-app.logs"])] }),
        )
      ).body.ok,
    ).toBe(true);
    expect(await data(object, shop, "deploy.ensure_card", input)).toMatchObject({ created: true });
    await inDb(object, (sql) => {
      const graph = loadGraph(sql);
      const carols = [...graph.members.values()].filter(
        (member) => member.kind === "leaf" && member.externalId === "carol@example.com",
      );
      expect(carols).toHaveLength(1);
      const onCard = [...graph.wires.values()].filter(
        (each) => each.targetId === shopCard && each.who === carols[0]!.id,
      );
      expect(onCard.map((each) => each.level).sort()).toEqual(["control", "view"]);
      expect(getRoom(sql, getCard(sql, shopCard)!.roomId)?.name).toBe("Apps");
    });

    // An approval with no wires keeps the suggested Members as the Ask showed them, though a name changes meanwhile.
    const second = await seed();
    const secondAsk = (await op(second, shop, "deploy.ensure_card", input)).body.askId!;
    expect((await op(second, ana, "ask.answer", approve(secondAsk, {}))).body.ok).toBe(true);
    await inDb(second, (sql) => {
      putMember(sql, { id: "family", kind: "set", body: { name: "Old family" } });
      putMember(sql, { id: "family2", kind: "set", body: { name: "Family" } });
    });
    expect(await data(second, shop, "deploy.ensure_card", input)).toMatchObject({ created: true });
    await inDb(second, (sql) => {
      const whos = [...loadGraph(sql).wires.values()]
        .filter((each) => each.targetId === shopCard)
        .map((each) => each.who);
      expect(whos.sort()).toEqual(["everyone", "family", "repo:acme/shop"]);
      expect(getRoom(sql, getCard(sql, shopCard)!.roomId)?.name).toBe("Apps");
    });
  });
});

describe("zone cards on deploys", () => {
  const ZONE = "zone-example_com";
  const input = { key: "app", driver: "cf-worker", hostnames: ["shop.example.com"] };
  const shopCard = "app-shop-777-prod";
  const approveOnce = (askId: string) => ({
    askId,
    answer: "approve",
    duration: "once",
    targetScope: "card",
    opScope: "op",
  });

  it("asks for the zone in the same Ask as the first deploy, and keeps the app's hostnames free after", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (instance, state) => {
      instance.zoneNames = ["example.com", "other.org"];
      syncZoneCards(state.storage.sql, ["example.com", "other.org"]);
    });
    // In Private the repo holds nothing on the zone card: the zone joins the first deploy's Ask, and a timed approval
    // grants it on the zone card itself, not on Private.
    const asked = await op(object, shop, "deploy.ensure_card", input);
    expect(asked.status).toBe(202);
    const view = await askView(object, ana, asked.body.askId!);
    expect(view.text).toContain("shop.example.com");
    const approved = await op(object, ana, "ask.answer", {
      ...approveOnce(asked.body.askId!),
      duration: "1h",
      targetScope: "room",
    });
    expect(approved.body.ok).toBe(true);
    expect(await data(object, shop, "deploy.ensure_card", input)).toMatchObject({
      cardId: shopCard,
      created: true,
    });
    await inDb(object, (sql) => {
      const zoneWires = [...loadGraph(sql).wires.values()].filter((each) => each.targetId === ZONE);
      expect(zoneWires).toMatchObject([
        { targetKind: "card", who: "repo:acme/shop", level: "use", ops: ["deploy.ensure_card"] },
      ]);
      for (const each of zoneWires) deleteWire(sql, each.id);
    });

    // Without any zone grant, the app keeps deploying: its card holds its hostname, and a preview shares its zone.
    expect(await data(object, shop, "deploy.ensure_card", input)).toMatchObject({
      cardId: shopCard,
      created: false,
    });
    expect(
      await data(object, shopPreview, "deploy.preview_ensure", {
        cardId: shopCard,
        pr: 5,
        hostname: "shop-pr-5.example.com",
      }),
    ).toMatchObject({ cardId: "app-shop-777-pr-5" });
    // A preview in a zone where the app holds nothing needs that zone's grant.
    const elsewhere = await op(object, shopPreview, "deploy.preview_ensure", {
      cardId: shopCard,
      pr: 5,
      hostname: "shop-pr-5.other.org",
    });
    expect(elsewhere.status).toBe(403);
    expect(elsewhere.body.error?.message).toBe(
      "You may not use the domain of shop-pr-5.other.org here yet. Ask for it with domains.add.",
    );
  });

  it("refuses a first-deploy Ask approval when the approver lacks use on the zone card", async () => {
    const object = await seed();
    await runInDurableObject(stub(object), (instance, state) => {
      instance.zoneNames = ["example.com"];
      syncZoneCards(state.storage.sql, ["example.com"]);
    });
    await inDb(object, (sql) => {
      addMemberEdge(sql, "approvers", "bob");
      putWire(sql, wire("w-bob-deployments", { targetId: "deployments", who: "bob" }));
    });
    const asked = await op(object, shop, "deploy.ensure_card", input);
    expect(asked.status).toBe(202);
    // Bob controls Deployments and is in approvers, but lacks use on the zone card in Private.
    const refused = await op(object, bob, "ask.answer", approveOnce(asked.body.askId!));
    expect(refused.status).toBe(403);
    // Once Bob holds use on the zone card, he can approve once.
    await inDb(object, (sql) => {
      putWire(sql, wire("w-bob-zone", { targetKind: "card", targetId: ZONE, who: "bob", level: "use" }));
    });
    const approved = await op(object, bob, "ask.answer", approveOnce(asked.body.askId!));
    expect(approved.body.ok).toBe(true);
  });
});

describe("Worker deployment through a phone decision", () => {
  it("reserves one upload for the approved module and reports consumption after a lost reply", async () => {
    const object = await seed();
    const cardId = "api";
    await inDb(object, (sql) => {
      putCard(
        sql,
        card(cardId, {
          roomId: "team",
          placeId: PLACE_EDGE_ID,
          capabilities: {
            workload: { driver: "cf-worker", status: "online", script: "kitshn-api", hostnames: [] },
          },
        }),
      );
      putWire(sql, wire("w-api", { targetKind: "card", targetId: cardId, who: "bob", asks: "approvers" }));
    });
    const uploads = () => runInDurableObject(stub(object), (instance) => instance.workers.uploads.slice());
    const module = 'export default { fetch() { return new Response("v1") } }';
    const deploy = (bytes: string) => op(object, bob, "cf-app.deploy", { cardId, module: bytes });
    const asked = await deploy(module);
    expect(asked.status).toBe(202);
    const askId = asked.body.askId!;
    const read = () => data(object, bob, "ask.read", { askId });
    expect(await read()).toMatchObject({ nextAction: { kind: "wait", onApproval: "returnToClient" } });
    const view = await askView(object, ana, askId);
    expect(view).toMatchObject({ op: "cf-app.deploy", cardId, deploy: null });
    expect(JSON.stringify(view)).not.toContain("new Response");
    await data(object, ana, "ask.answer", {
      askId,
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    });
    expect(await read()).toMatchObject({
      state: "approved",
      used: false,
      nextAction: { kind: "retryExact" },
    });
    const changed = await deploy(module.replace("v1", "v2"));
    expect(changed.status).toBe(202);
    expect(changed.body.askId).not.toBe(askId);
    const nextView = await askView(object, ana, changed.body.askId!);
    expect(nextView).toMatchObject({ op: "cf-app.deploy", cardId, state: "pending" });
    expect(view.text).toMatch(/Module SHA-256 [a-f0-9]{64}/);
    expect(nextView.text).not.toEqual(view.text);
    expect(JSON.stringify(nextView)).not.toContain("new Response");
    expect(await read()).toMatchObject({ used: false, nextAction: { kind: "retryExact" } });
    expect(await uploads()).toEqual([]);

    // Discard the response and recover by the request ID of the approved retry.
    const requestId = crypto.randomUUID();
    await op(object, bob, "cf-app.deploy", { cardId, module }, requestId);
    const receipt = await data(object, bob, "command.status", { requestId });
    expect(receipt).toMatchObject({
      op: "cf-app.deploy",
      outcome: "confirmed",
      result: { script: "kitshn-api", observedVersion: "12345678-aaaa-bbbb-cccc-000000000001" },
    });
    expect(await read()).toMatchObject({ used: true, nextAction: { kind: "verify", reason: "consumed" } });
    expect(await uploads()).toEqual([{ path: "/accounts/acct/workers/scripts/kitshn-api", module }]);
    expect(
      await inDb(object, (sql) =>
        sql.exec("SELECT kind, caller, state FROM jobs WHERE card_id = ?", cardId).toArray(),
      ),
    ).toEqual([{ kind: "deploy", caller: "bob", state: "succeeded" }]);
  });
});

describe("a suggested address (state/addresses)", () => {
  it("a suggested address says to nobody without the right whether somebody has it", async () => {
    const object = await seed();
    await inDb(object, (sql) =>
      putMember(sql, {
        id: "carol",
        kind: "leaf",
        verifier: "person",
        externalId: "carol@example.com",
        body: { name: "Carol" },
      }),
    );
    const input = (email: string, key: string) => ({
      key,
      driver: "cf-worker",
      hostnames: [key + ".example.com"],
      suggest: { room: "team", wires: [{ who: { kind: "email", email }, level: "view" }] },
      envSummary: [],
    });
    const seen = [];
    for (const [email, key] of [
      ["carol@example.com", "one"],
      ["nobody@example.com", "two"],
    ] as const) {
      const asked = await op(object, shop, "deploy.ensure_card", input(email, key));
      const askId = asked.body.askId!;
      const mine = await askView(object, shop, askId);
      const read = await op(object, shop, "ask.read", { askId });
      seen.push({
        status: asked.status,
        wires: mine.deploy?.["wires"],
        read: JSON.stringify(read.body).slice(0, 1500),
      });
    }
    const [hit, miss] = seen.map(({ wires }) =>
      (wires as { memberId: string | null }[] | undefined)?.map(({ memberId }) => memberId),
    );
    expect(hit).toEqual(miss);
  });
});

describe("a suggested address, on the page and in the answer", () => {
  it("neither who controls one Room nor the agent that asks them learns who has a suggested address", async () => {
    const object = await seed();
    const bobs = { verifier: "person", externalId: "bobby@example.com" };
    const bot = { verifier: "token", externalId: "bot-x" };
    await inDb(object, (sql) => {
      putMember(sql, {
        id: "carol",
        kind: "leaf",
        verifier: "person",
        externalId: "carol@example.com",
        body: { name: "Carol" },
      });
      putMember(sql, { id: "bobby", kind: "leaf", ...bobs, body: { name: "Bobby" } } as never);
      putMember(sql, { id: "botx", kind: "leaf", ...bot, body: { name: "botx" } } as never);
      const w = {
        targetKind: "room",
        targetId: "team",
        level: "control",
        ops: null,
        needsPasskey: false,
        endsAt: null,
      } as const;
      putWire(sql, { ...w, id: "w-bobby", who: "bobby", asks: null });
      putWire(sql, { ...w, id: "w-botx", who: "botx", asks: "bobby" });
    });
    const input = (email: string, key: string) => ({
      key,
      cardId: "app-" + key,
      driver: "cf-worker",
      hostnames: [],
      suggest: { room: "team", wires: [{ who: { kind: "email", email }, level: "view" }] },
      envSummary: [],
    });
    const out = [];
    for (const [email, key] of [
      ["carol@example.com", "one"],
      ["nobody@example.com", "two"],
    ] as const) {
      const asked = await op(object, bot as never, "deploy.ensure_card", input(email, key));
      const direct = await op(object, bobs as never, "deploy.ensure_card", input(email, key + "d"));
      const askId = asked.body.askId;
      const page = askId ? await askView(object, bobs as never, askId) : null;
      out.push({
        asked: asked.body,
        direct: direct.body,
        wires: page?.deploy?.["wires"],
        effects: (page as { effects?: unknown } | null)?.effects,
      });
    }
    const plain = (value: unknown) =>
      JSON.stringify(value)
        .replaceAll("carol", "#")
        .replaceAll("nobody", "#")
        .replace(/app-(one|two)d?/g, "app")
        .replace(/"(one|two)d?/g, '"key')
        .replace(/\\"(one|two)d?\\"/g, "key")
        .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "id")
        .replace(/[0-9a-f]{40,}/g, "digest");
    expect(out[0]!.asked.askId).toBeTruthy();
    expect(plain(out[0])).toBe(plain(out[1]));
  });
});
