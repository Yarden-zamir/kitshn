import { describe, expect, it } from "vitest";
import type { StoreValue } from "../db/store.ts";
import { open, seal, storeKey, storesPlugin, type ValueRows } from "./stores.ts";
import { callPlugin, cardsOf } from "./testkit.ts";

const MASTER = "m".repeat(32);

function memoryRows() {
  const rows = new Map<string, StoreValue>();
  const id = (cardId: string, key: string) => `${cardId}/${key}`;
  const port: ValueRows = {
    get: (cardId, key) => rows.get(id(cardId, key)) ?? null,
    put: (value) => void rows.set(id(value.cardId, value.key), value),
    delete: (cardId, key) => void rows.delete(id(cardId, key)),
    keys: (cardId) => [...rows.values()].filter((row) => row.cardId === cardId).map((row) => row.key),
  };
  return { rows, port };
}

function setup(stores: { secret?: object; values?: object } = {}) {
  const { rows, port } = memoryRows();
  const plugin = storesPlugin({
    masterKey: MASTER,
    rows: port,
    cards: cardsOf(
      { id: "sec", kind: "secret-store", body: stores.secret ?? {} },
      { id: "val", kind: "value-store", body: stores.values ?? {} },
    ),
  });
  const call = (name: string, input: object, preview = false) =>
    callPlugin(plugin, `stores.${name}`, input, { preview });
  const set = (cardId: string, key: string, value: string, preview = false) =>
    call("set", { cardId, key, value, preview });
  return { rows, call, set };
}

describe("stores AES-256-GCM", () => {
  it("opens what it sealed, and only for the same card and key", async () => {
    const key = await storeKey(MASTER);
    const sealed = await seal(key, "sec", "TOKEN", "s3cret");
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(await open(key, "sec", "TOKEN", sealed)).toBe("s3cret");
    await expect(open(key, "sec", "OTHER", sealed)).rejects.toThrow();
    await expect(open(await storeKey("x".repeat(32)), "sec", "TOKEN", sealed)).rejects.toThrow();
  });

  it("keeps secret values encrypted in the rows and plain values plain", async () => {
    const { rows, set, call } = setup();
    await set("sec", "TOKEN", "s3cret");
    await set("val", "URL", "https://x");
    expect(rows.get("sec/TOKEN")).toMatchObject({ encrypted: true });
    expect(rows.get("sec/TOKEN")!.value).not.toContain("s3cret");
    expect(rows.get("val/URL")).toEqual({ cardId: "val", key: "URL", value: "https://x", encrypted: false });
    expect(await call("read", { cardId: "sec", key: "TOKEN" })).toEqual({ value: "s3cret" });
  });
});

describe("stores ops", () => {
  it("view lists key names of a secret store and keys with values of a value store", async () => {
    const { set, call } = setup();
    await set("sec", "TOKEN", "s3cret");
    await set("val", "URL", "https://x");
    const secret = await call("list", { cardId: "sec" });
    expect(secret).toEqual({
      kind: "secret-store",
      keys: [{ key: "TOKEN", allowInPreviews: true, previewOverride: false }],
    });
    expect(JSON.stringify(secret)).not.toContain("s3cret");
    expect(await call("list", { cardId: "val" })).toMatchObject({ values: { URL: "https://x" } });
  });

  it("a preview reads a key only when its store or key allows previews", async () => {
    const { set, call } = setup({
      secret: { allowInPreviews: false, keys: { OPEN: { allowInPreviews: true } } },
    });
    await set("sec", "PROD", "prod-secret");
    await set("sec", "OPEN", "shared");
    await expect(call("read", { cardId: "sec", key: "PROD" }, true)).rejects.toMatchObject({
      code: "refused",
    });
    expect(await call("read", { cardId: "sec", key: "OPEN" }, true)).toEqual({ value: "shared" });
    expect(await call("read", { cardId: "sec", key: "PROD" })).toEqual({ value: "prod-secret" });
  });

  it("a preview gets the preview override value instead of the real one", async () => {
    const { set, call } = setup({ secret: { allowInPreviews: false } });
    await set("sec", "DB", "prod-db");
    await set("sec", "DB", "preview-db", true);
    expect(await call("read", { cardId: "sec", key: "DB" }, true)).toEqual({ value: "preview-db" });
    expect(await call("read", { cardId: "sec", key: "DB" })).toEqual({ value: "prod-db" });
    expect(await call("list", { cardId: "sec" })).toMatchObject({
      keys: [{ key: "DB", previewOverride: true }],
    });
  });

  it("inject gives every key, or refuses the whole preview call when one key is blocked", async () => {
    const { set, call } = setup({ secret: { keys: { PROD: { allowInPreviews: false } } } });
    await set("sec", "A", "1");
    await set("sec", "PROD", "2");
    expect(await call("inject", { cardId: "sec", keys: null })).toEqual({ values: { A: "1", PROD: "2" } });
    await expect(call("inject", { cardId: "sec", keys: null }, true)).rejects.toMatchObject({
      code: "refused",
      message: expect.stringContaining("PROD"),
    });
    expect(await call("inject", { cardId: "sec", keys: ["A"] }, true)).toEqual({ values: { A: "1" } });
  });

  it("delete removes a key with its preview value; a preview cannot write", async () => {
    const { rows, set, call } = setup();
    await set("val", "A", "1");
    await set("val", "A", "p", true);
    await set("val", "B", "x");
    const asPreview = true;
    await expect(
      call("set", { cardId: "val", key: "C", value: "y", preview: false }, asPreview),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      call("delete", { cardId: "val", key: "B", preview: false }, asPreview),
    ).rejects.toMatchObject({
      code: "refused",
    });
    await call("delete", { cardId: "val", key: "A", preview: false });
    expect([...rows.keys()]).toEqual(["val/B"]);
  });

  it("rejects a key that is no variable name and a card that is no store", async () => {
    const { set } = setup();
    await expect(set("val", "preview:A", "x")).rejects.toMatchObject({ code: "invalid" });
    await expect(set("nope", "A", "x")).rejects.toMatchObject({ code: "not-found" });
  });
});
