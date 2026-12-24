import { EVERYONE_MEMBER_ID, type MemberId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { opButtonOpProblem } from "@kitshn/core/active-site";
import {
  CLIPBOARD_MAX_BYTES,
  CLIPBOARD_MAX_SLOTS,
  ClipboardStore,
  clipboardPlugin,
  utf8Bytes,
  type ClipSlot,
} from "./clipboard.ts";
import { PluginError } from "./contract.ts";
import { createRegistry } from "./registry.ts";
import { cardsOf } from "./testkit.ts";

const T0 = 1_000_000;

/** Ana's laptop and phone sit in one identity; Bob is his own principal. */
function setup() {
  const store = new ClipboardStore();
  const principals: Record<string, string> = { "ana-mac": "ana", "ana-phone": "ana", bob: "bob" };
  const registry = createRegistry([
    clipboardPlugin({
      store,
      cards: cardsOf(
        { id: "box", capabilities: { place: {} } },
        { id: "place-edge", capabilities: { place: {} } },
        { id: "notes", capabilities: { workload: { driver: "site" } } },
      ),
      principalOf: (memberId) => principals[memberId] ?? memberId,
      nameOf: (memberId) => `name of ${memberId}`,
    }),
  ]);
  const call = async (
    who: string,
    op: string,
    input: object,
    { now = T0, preview = false }: { now?: number; preview?: boolean } = {},
  ) =>
    (await registry.run(registry.prepare(`clipboard.${op}`, input), {
      caller: { memberId: who as MemberId, preview },
      now,
      body: null,
    })) as Record<string, unknown>;
  return { store, registry, call };
}

const slot = (text: string, createdAt: number): ClipSlot => ({
  text,
  bytes: utf8Bytes(text),
  createdAt,
  expiresAt: createdAt + 60_000,
  once: false,
  from: "x",
});

describe("clipboard ops", () => {
  it("shares one slot across the leaves of an identity, and no other principal sees it", async () => {
    const { call } = setup();
    expect(await call("ana-mac", "write", { text: "héllo" })).toEqual({
      ok: true,
      bytes: 6,
      expiresAt: T0 + 120_000,
      once: false,
      slot: "principal",
    });
    expect(await call("ana-phone", "read", {})).toMatchObject({
      empty: false,
      text: "héllo",
      from: "name of ana-mac",
    });
    expect(await call("bob", "read", {})).toEqual({ ok: true, empty: true });
    await call("bob", "write", { text: "bob's" });
    expect(await call("ana-mac", "read", {})).toMatchObject({ text: "héllo" });
  });

  it("forgets a slot at its TTL", async () => {
    const { call } = setup();
    await call("ana-mac", "write", { text: "short", ttlSeconds: 5 });
    expect(await call("ana-mac", "read", {}, { now: T0 + 4_999 })).toMatchObject({ empty: false });
    expect(await call("ana-mac", "read", {}, { now: T0 + 5_000 })).toEqual({ ok: true, empty: true });
  });

  it("burns a once slot on the first read, and deletes on read with clear", async () => {
    const { call } = setup();
    await call("ana-mac", "write", { text: "burn", once: true });
    expect(await call("ana-phone", "read", {})).toMatchObject({ text: "burn", once: true });
    expect(await call("ana-phone", "read", {})).toEqual({ ok: true, empty: true });
    await call("ana-mac", "write", { text: "keep" });
    expect(await call("ana-mac", "read", {})).toMatchObject({ text: "keep" });
    expect(await call("ana-mac", "read", { clear: true })).toMatchObject({ text: "keep" });
    expect(await call("ana-mac", "read", {})).toEqual({ ok: true, empty: true });
  });

  it("clears a slot", async () => {
    const { call } = setup();
    await call("ana-mac", "write", { text: "x" });
    expect(await call("ana-phone", "clear", {})).toEqual({ ok: true, cleared: true });
    expect(await call("ana-phone", "clear", {})).toEqual({ ok: true, cleared: false });
  });

  it("caps the text in UTF-8 bytes and never names it in the refusal", async () => {
    const { call } = setup();
    // 3 bytes per character, so the UTF-16 length is a third of the byte count.
    const full = "€".repeat(CLIPBOARD_MAX_BYTES / 4) + "a".repeat(CLIPBOARD_MAX_BYTES / 4);
    expect(utf8Bytes(full)).toBe(CLIPBOARD_MAX_BYTES);
    expect(await call("ana-mac", "write", { text: full })).toMatchObject({ bytes: CLIPBOARD_MAX_BYTES });
    const over = `${full}a`;
    const refusal = await call("ana-mac", "write", { text: over }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(PluginError);
    expect((refusal as PluginError).message).not.toContain("€€€");
  });

  it("refuses a TTL out of range without echoing the text", () => {
    const { registry } = setup();
    for (const ttlSeconds of [4, 901, 1.5]) {
      const prepare = () => registry.prepare("clipboard.write", { text: "hunter2-secret", ttlSeconds });
      expect(prepare).toThrow(PluginError);
      expect(() => prepare()).not.toThrow(/hunter2/);
    }
  });

  it("names use on a machine slot, and nothing for the caller's own slot", () => {
    const { registry } = setup();
    expect(registry.prepare("clipboard.read", {}).requirements).toEqual([]);
    expect(registry.prepare("clipboard.read", { cardId: "box" }).requirements).toEqual([
      { targetKind: "card", targetId: "box", level: "use", op: "clipboard.read" },
    ]);
  });

  it("keeps a machine slot apart from the principal slot, and refuses a card that is no machine", async () => {
    const { call } = setup();
    await call("ana-mac", "write", { cardId: "box", text: "to the box" });
    expect(await call("ana-mac", "read", {})).toEqual({ ok: true, empty: true });
    expect(await call("bob", "read", { cardId: "box" })).toMatchObject({ text: "to the box" });
    for (const cardId of ["notes", "place-edge"])
      await expect(call("ana-mac", "write", { cardId, text: "x" }), cardId).rejects.toMatchObject({
        code: "invalid",
      });
    await expect(call("ana-mac", "read", { cardId: "gone" })).rejects.toMatchObject({ code: "not-found" });
  });

  it("refuses everyone and pull request runs", async () => {
    const { call } = setup();
    await expect(call(EVERYONE_MEMBER_ID, "read", {})).rejects.toMatchObject({ code: "refused" });
    await expect(call("ana-mac", "write", { text: "x" }, { preview: true })).rejects.toMatchObject({
      code: "refused",
    });
  });

  it("is never an Active Site op button", () => {
    for (const op of ["clipboard.read", "clipboard.write", "clipboard.clear"])
      expect(opButtonOpProblem(op)).not.toBeNull();
  });
});

describe("ClipboardStore", () => {
  it("holds at most its slot count, dropping expired slots first and then the oldest write", () => {
    const store = new ClipboardStore();
    for (let i = 0; i < CLIPBOARD_MAX_SLOTS; i++) store.put(`k${i}`, slot(`t${i}`, T0 + i), T0 + i);
    expect(store.size).toBe(CLIPBOARD_MAX_SLOTS);
    // A rewrite of k0 makes k1 the oldest.
    store.put("k0", slot("again", T0 + 100), T0 + 100);
    store.put("new", slot("new", T0 + 101), T0 + 101);
    expect(store.size).toBe(CLIPBOARD_MAX_SLOTS);
    expect(store.get("k1", T0 + 101)).toBeNull();
    expect(store.get("k0", T0 + 101)?.text).toBe("again");
    expect(store.get("k2", T0 + 101)?.text).toBe("t2");
    // At T0 + 60_010, the nine slots k2..k10 expired: a new write takes a freed place and evicts no live slot.
    store.put("late", slot("late", T0 + 60_010), T0 + 60_010);
    expect(store.size).toBe(CLIPBOARD_MAX_SLOTS - 9 + 1);
    expect(store.get("k11", T0 + 60_010)?.text).toBe("t11");
  });
});
