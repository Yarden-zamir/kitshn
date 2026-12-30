import {
  EVERYONE_MEMBER_ID,
  buildGraph,
  evaluateRule,
  type CardId,
  type Graph,
  type MemberId,
  type RoomId,
  type Wire,
  type WireId,
} from "@kitshn/core";
import { describe, expect, it } from "vitest";
import type { StoreValue } from "../db/store.ts";
import { card } from "../db/testkit.ts";
import { toCard } from "../kernel/graph.ts";
import { createRegistry } from "./registry.ts";
import { kernelProdEnv, open, seal, storeKey, valuesPlugins, type ValueRows } from "./stores.ts";

const MASTER = "m".repeat(32);

function memoryRows() {
  const rows = new Map<string, StoreValue>();
  const id = (cardId: string, key: string) => `${cardId}/${key}`;
  const port: ValueRows = {
    get: (cardId, key) => rows.get(id(cardId, key)) ?? null,
    put: (value) => void rows.set(id(value.cardId, value.key), value),
    delete: (cardId, key) => void rows.delete(id(cardId, key)),
    keyKinds: (cardId) =>
      [...rows.values()]
        .filter((row) => row.cardId === cardId)
        .map(({ key, encrypted }) => ({ key, encrypted })),
    keys: (cardId) => [...rows.values()].filter((row) => row.cardId === cardId).map((row) => row.key),
  };
  return { rows, port };
}

const leaf = (id: string) => ({
  kind: "leaf" as const,
  id: id as MemberId,
  name: id,
  verifier: "person" as const,
  externalId: `${id}@x`,
});
const wire = (id: string, who: string, ops: readonly string[] | null): Wire => ({
  id: id as WireId,
  targetKind: "card",
  targetId: "app" as CardId,
  who: who as MemberId,
  level: "control",
  ops,
  needsPasskey: false,
  asks: null,
  endsAt: null,
});

/**
 * The card `app` (any card: a Compose workload) holds the secrets and values. `owner` controls it in full; `api`
 * holds `control` narrowed to `secrets.read.API_KEY`; `region` to `values.read.REGION`; `all` to `secrets.read.*`;
 * `viewer` holds only `view`; `step` controls it in full with a passkey, and `asker` after `owner` approves.
 */
function setup(meta: object | null = null, extra: Wire[] = []) {
  const { rows, port } = memoryRows();
  const appCard = toCard(
    card("app", {
      roomId: "work",
      capabilities: {
        workload: { driver: "compose" },
        ...(meta === null ? {} : { values_meta: meta as never }),
      },
    }),
  );
  const graph: Graph = buildGraph({
    rooms: [{ id: "work" as RoomId, parentRoomId: null, name: "work" }],
    cards: [appCard],
    members: [
      {
        kind: "leaf",
        id: EVERYONE_MEMBER_ID,
        name: "Everyone",
        verifier: "everyone",
        externalId: "everyone",
      },
      ...["owner", "api", "region", "all", "viewer", "step", "asker"].map(leaf),
    ],
    wires: [
      ...extra,
      wire("w-owner", "owner", null),
      wire("w-api", "api", ["secrets.read.API_KEY"]),
      wire("w-region", "region", ["values.read.REGION"]),
      wire("w-all", "all", ["secrets.read.*"]),
      { ...wire("w-viewer", "viewer", null), level: "view" },
      { ...wire("w-step", "step", null), needsPasskey: true },
      { ...wire("w-asker", "asker", null), asks: "owner" as MemberId },
    ],
  });
  const registry = createRegistry(
    valuesPlugins({
      masterKey: MASTER,
      rows: port,
      cards: { get: (id) => (id === "app" ? appCard : null) },
      graph: () => graph,
    }),
  );
  const call = async (
    name: string,
    input: object,
    options: { memberId?: string; preview?: boolean; passkey?: boolean } = {},
  ) =>
    registry.run(registry.prepare(name, input), {
      caller: {
        memberId: (options.memberId ?? "owner") as MemberId,
        preview: options.preview ?? false,
        passkey: options.passkey ?? false,
      },
      now: 1,
      body: null,
    });
  /** Whether the one rule runs this call for this Member, as the kernel checks it before `run`. */
  const runs = (memberId: string, name: string, input: object) =>
    evaluateRule(
      graph,
      {
        caller: memberId as MemberId,
        passkey: false,
        requirements: registry.prepare(name, input).requirements,
      },
      1,
    ).verdict === "run";
  const set = (key: string, value: string, secret = true, preview = false) =>
    call(secret ? "secrets.set" : "values.set", { cardId: "app", key, value, preview });
  return { rows, call, runs, set, registry };
}

describe("secrets AES-256-GCM", () => {
  it("opens what it sealed, and only for the same card and key", async () => {
    const key = await storeKey(MASTER);
    const sealed = await seal(key, "sec", "TOKEN", "s3cret");
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(await open(key, "sec", "TOKEN", sealed)).toBe("s3cret");
    await expect(open(key, "sec", "OTHER", sealed)).rejects.toThrow();
    await expect(open(await storeKey("x".repeat(32)), "sec", "TOKEN", sealed)).rejects.toThrow();
  });
});

describe("universal secrets and values", () => {
  it("keeps secrets and plain values of one card in one namespace, each with its own encryption", async () => {
    const { rows, set, call } = setup();
    await set("API_KEY", "s3cret");
    await set("REGION", "eu", false);
    expect(rows.get("app/API_KEY")).toMatchObject({ encrypted: true });
    expect(rows.get("app/API_KEY")!.value).not.toContain("s3cret");
    expect(rows.get("app/REGION")).toEqual({ cardId: "app", key: "REGION", value: "eu", encrypted: false });
    expect(await call("secrets.read", { cardId: "app", key: "API_KEY" })).toEqual({ value: "s3cret" });
    expect(await call("values.read", { cardId: "app", key: "REGION" })).toEqual({ value: "eu" });
    // One key has one kind: a secret op refuses a plain key and the other way round.
    await expect(call("values.read", { cardId: "app", key: "API_KEY" })).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(set("REGION", "x")).rejects.toMatchObject({ code: "invalid" });
  });

  it("needs control for every op, narrowed by Wire.ops to one key or every key", async () => {
    const { set, runs } = setup();
    await set("API_KEY", "s3cret");
    await set("DB_URL", "postgres://", true);
    await set("REGION", "eu", false);
    const read = (key: string) => ({ cardId: "app", key });
    expect(runs("owner", "secrets.read", read("API_KEY"))).toBe(true);
    expect(runs("api", "secrets.read", read("API_KEY"))).toBe(true);
    expect(runs("api", "secrets.read", read("DB_URL"))).toBe(false);
    expect(runs("api", "secrets.set", { cardId: "app", key: "API_KEY", value: "x", preview: false })).toBe(
      false,
    );
    expect(runs("region", "values.read", read("REGION"))).toBe(true);
    expect(runs("region", "secrets.read", read("API_KEY"))).toBe(false);
    expect(runs("all", "secrets.read", read("DB_URL"))).toBe(true);
    // Every key at once (a recipe bag, an Action) needs `secrets.read.*`.
    expect(runs("all", "secrets.inject", { cardId: "app", keys: null })).toBe(true);
    expect(runs("api", "secrets.inject", { cardId: "app", keys: null })).toBe(false);
    expect(runs("api", "secrets.inject", { cardId: "app", keys: ["API_KEY"] })).toBe(true);
    // `view` never reads a value.
    expect(runs("viewer", "secrets.read", read("API_KEY"))).toBe(false);
    expect(runs("viewer", "values.read", read("REGION"))).toBe(false);
  });

  it("lists only current names authorized for the actual key kind without annotations", async () => {
    const { set, call, rows } = setup();
    const names = (memberId: string) =>
      call("secrets.names", { cardId: "app", _passive: true }, { memberId });
    await set("API_KEY", "secret");
    await set("REGION", "eu", false);
    await set("REGION", "test", false, true);
    expect(await names("owner")).toEqual({ keys: ["API_KEY", "REGION"] });
    expect(await names("api")).toEqual({ keys: ["API_KEY"] });
    expect(await names("region")).toEqual({ keys: ["REGION"] });
    for (const who of ["viewer", "asker", EVERYONE_MEMBER_ID])
      await expect(names(who)).rejects.toMatchObject({ code: "refused" });
    // It says what is missing, and asks nobody (test/v3-owner-reads.test.ts).
    await expect(names("step")).rejects.toMatchObject({ code: "passkey" });
    rows.delete("app/API_KEY");
    expect(await names("owner")).toEqual({ keys: ["REGION"] });
    await set("API_KEY", "plain", false);
    await expect(names("api")).rejects.toMatchObject({ code: "refused" });
  });

  it("secrets.list shows a narrow Wire only the keys that it may read, never the names of their siblings", async () => {
    const { set, call } = setup();
    await set("API_KEY", "s3cret");
    await set("DB_URL", "postgres://");
    await set("REGION", "eu", false);
    const keysFor = async (memberId: string) =>
      ((await call("secrets.list", { cardId: "app" }, { memberId })) as { keys: { key: string }[] }).keys.map(
        (entry) => entry.key,
      );
    expect(await keysFor("owner")).toEqual(["API_KEY", "DB_URL", "REGION"]);
    expect(await keysFor("api")).toEqual(["API_KEY"]);
    expect(await keysFor("region")).toEqual(["REGION"]);
    await expect(keysFor("viewer")).rejects.toMatchObject({ code: "refused" });
    await expect(keysFor("step")).rejects.toMatchObject({ code: "passkey" });
    const listed = await call("secrets.list", { cardId: "app" }, { memberId: "owner" });
    expect(JSON.stringify(listed)).not.toContain("s3cret");
    expect(listed).toMatchObject({
      keys: expect.arrayContaining([expect.objectContaining({ key: "REGION", value: "eu" })]),
    });
    // A card that does not exist answers as one that the caller may not list, so card ids cannot be probed.
    await expect(call("secrets.list", { cardId: "nope" }, { memberId: "api" })).rejects.toMatchObject({
      code: "refused",
    });
  });

  it("a preview reads a key only when values_meta allows it, or its preview override value", async () => {
    const { set, call } = setup({ allowInPreviews: false, keys: { OPEN: { allowInPreviews: true } } });
    await set("PROD", "prod-secret");
    await set("OPEN", "shared");
    await expect(
      call("secrets.read", { cardId: "app", key: "PROD" }, { preview: true }),
    ).rejects.toMatchObject({
      code: "refused",
    });
    expect(await call("secrets.read", { cardId: "app", key: "OPEN" }, { preview: true })).toEqual({
      value: "shared",
    });
    await set("PROD", "preview-db", true, true);
    expect(await call("secrets.read", { cardId: "app", key: "PROD" }, { preview: true })).toEqual({
      value: "preview-db",
    });
    await expect(
      call("secrets.set", { cardId: "app", key: "X", value: "y", preview: false }, { preview: true }),
    ).rejects.toMatchObject({ code: "refused" });
  });

  it("inject gives every key with the keychain cache time of the card, or refuses the whole preview call when one key is blocked", async () => {
    const { set, call } = setup({ keys: { PROD: { allowInPreviews: false } }, offlineCacheTtl: "2h" });
    await set("A", "1");
    await set("PROD", "2");
    await set("PLAIN", "3", false);
    expect(await call("secrets.inject", { cardId: "app", keys: null })).toEqual({
      values: { A: "1", PROD: "2", PLAIN: "3" },
      // Only the encrypted keys: a plain value is never masked in output (K-1834).
      secretKeys: ["A", "PROD"],
      offlineCacheTtlMs: 2 * 60 * 60_000,
    });
    // A read that needed a passkey or an approved Ask is never cached for keyless offline reads.
    for (const options of [{ memberId: "step", passkey: true }, { memberId: "asker" }])
      expect(await call("secrets.inject", { cardId: "app", keys: null }, options)).toMatchObject({
        offlineCacheTtlMs: null,
      });
    await expect(
      call("secrets.inject", { cardId: "app", keys: null }, { preview: true }),
    ).rejects.toMatchObject({
      code: "refused",
      message: expect.stringContaining("PROD"),
    });
  });

  it("a secret that lost its value stops a deploy that takes it, and never reads as empty", async () => {
    const { rows, port } = memoryRows();
    rows.set("app/PORT", { cardId: "app", key: "PORT", value: "8080", encrypted: false });
    rows.set("app/TOKEN", { cardId: "app", key: "TOKEN", value: "", encrypted: true });
    const env = await kernelProdEnv(
      {
        masterKey: MASTER,
        rows: port,
        cards: { get: () => toCard(card("app", { roomId: "work" })) },
        graph: () => {
          throw new Error("kitshn itself asks no graph");
        },
        apps: {
          bindings: () => ({}),
          setBindings: () => {},
          envOf: () => ({ appKey: "app", env: {}, previewStores: {}, secrets: ["app"], previews: false }),
          appCards: () => [],
          isPreview: () => false,
        },
      },
      "app" as CardId,
    );
    expect(env?.values).toEqual({ PORT: "8080" });
    expect(env?.problems).toEqual(["TOKEN of app has no value"]);
  });

  it("delete removes a key with its preview value, and only through the op of its kind", async () => {
    const { rows, set, call } = setup();
    await set("A", "1", false);
    await set("A", "p", false, true);
    await expect(call("secrets.delete", { cardId: "app", key: "A", preview: false })).rejects.toMatchObject({
      code: "invalid",
    });
    await call("values.delete", { cardId: "app", key: "A", preview: false });
    expect([...rows.keys()]).toEqual([]);
    await expect(set("preview:A", "x")).rejects.toMatchObject({ code: "invalid" });
  });
});

it("caps each cached key at the last independent no-Ask grant and its own expiry", async () => {
  const { set, call } = setup({ offlineCacheTtl: "2h", keys: { B: { expiresAt: 40 } } }, [
    { ...wire("timed", "viewer", ["secrets.read.*"]), endsAt: 10 },
    { ...wire("longer", "viewer", ["secrets.read.B"]), endsAt: 50 },
    { ...wire("ask", "viewer", null), asks: "owner" as MemberId },
    { ...wire("step", "viewer", null), needsPasskey: true },
  ]);
  await set("A", "1");
  await set("B", "2");
  expect(
    await call("secrets.inject", { cardId: "app", keys: ["A", "B"] }, { memberId: "viewer" }),
  ).toMatchObject({
    offlineCacheTtlMs: 9,
    offlineCacheUntil: { A: 10, B: 40 },
  });
});
