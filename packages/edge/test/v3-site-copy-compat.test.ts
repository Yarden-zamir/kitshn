import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SiteDO } from "../src/v3/site/do.ts";
import { stubAccessCerts } from "./access.ts";
import { add, file, object, site, type Answer } from "./site-files.ts";
import { made, op, person } from "./worker.ts";

beforeEach(() => stubAccessCerts());
afterEach(() => vi.restoreAllMocks());

it("ordinary file parts and exports keep their Site read budget and response shape", async () => {
  const { cardId } = await site("copy-cost");
  expect((await add(file(cardId, "cat"), "cat")).ok).toBe(true);
  const get = vi.spyOn(SiteDO.prototype, "getUpload");
  const stats = vi.spyOn(SiteDO.prototype, "uploadStats");
  const selects: string[] = [];
  await runInDurableObject(object(cardId), (_instance, { storage }) => {
    const exec = storage.sql.exec.bind(storage.sql);
    vi.spyOn(storage.sql, "exec").mockImplementation((query, ...params) => {
      if (query.startsWith("SELECT * FROM uploads ORDER BY")) selects.push(query);
      return exec(query, ...params);
    });
  });
  expect((await op("site.upload_read", { cardId, id: "one", offset: 1 })).data).toEqual({
    base64: btoa("at"),
    next: null,
  });
  expect((await op("site.export", { cardId })).data).toEqual({
    version: 1,
    kv: [],
    rows: [],
    uploads: [
      {
        id: "one",
        filename: "cat.png",
        contentType: "image/png",
        sizeBytes: 3,
        createdAt: 1_700_000_000_000,
        createdBy: "ana",
      },
    ],
  });
  expect({
    fileLookups: get.mock.calls.length,
    stats: stats.mock.calls.length,
    lists: selects.length,
  }).toEqual({ fileLookups: 1, stats: 0, lists: 1 });
});

async function ordinary(name: string) {
  const { cardId } = await site(name);
  const email = name + "@example.com";
  await made(
    "wire.set",
    {
      wireId: null,
      targetKind: "card",
      targetId: cardId,
      who: await person(email),
      level: "control",
      ops: null,
      needsPasskey: false,
      asks: "owner",
      endsAt: null,
    },
    "wireId",
  );
  const read = (offset: number): Promise<Answer> =>
    op("site.upload_read", { cardId, id: "one", offset }, email);
  return { cardId, email, read };
}

it("ordinary one-time approvals keep distinct requests for different parts", async () => {
  const { read, cardId } = await ordinary("copy-offset");
  expect((await add(file(cardId, "cat"), "cat")).ok).toBe(true);
  const first = await read(0);
  expect(first.askId).toEqual(expect.any(String));
  const second = await read(1);
  expect(second.askId).toEqual(expect.any(String));
  expect(second.askId).not.toBe(first.askId);
});

it("rejects a Site above the export limit before materializing uploads", async () => {
  const { cardId } = await site("copy-oversize");
  expect((await add(file(cardId, "cat"), "cat")).ok).toBe(true);
  const selects: string[] = [];
  await runInDurableObject(object(cardId), (_instance, { storage }) => {
    const exec = storage.sql.exec.bind(storage.sql);
    vi.spyOn(storage.sql, "exec").mockImplementation((query, ...params) => {
      if (query.startsWith("SELECT * FROM uploads ORDER BY")) selects.push(query);
      if (query.includes("SUM(length(CAST(value_json AS BLOB))")) return exec("SELECT 16777217 AS total");
      return exec(query, ...params);
    });
  });
  expect(await op("site.export", { cardId })).toMatchObject({
    ok: false,
    error: { code: "invalid", message: expect.stringContaining("too large") },
  });
  expect(selects).toEqual([]);
});

it("an approved copy lists its files, and each file asks for itself", async () => {
  const { cardId, email, read } = await ordinary("copy-guide");
  expect((await add(file(cardId, "cat"), "cat")).ok).toBe(true);
  const take = (): Promise<Answer> => op("site.export", { cardId }, email);
  const { askId } = await take();
  const answer = { askId, answer: "approve", duration: "once", targetScope: "card", opScope: "op" };
  expect(await op("ask.answer", answer)).toMatchObject({ ok: true });
  const copy = await take();
  expect(copy).toMatchObject({ ok: true, data: { uploads: [{ id: "one" }] } });
  expect(await read(0)).toMatchObject({ ok: false, askId: expect.any(String) });
});
