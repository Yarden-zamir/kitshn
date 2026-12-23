import { runInDurableObject } from "cloudflare:test";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCard, putCard } from "../src/v3/db/store.ts";
import { legacyCard } from "../src/v3/db/testkit.ts";
import { SiteGoBacks } from "../src/v3/kernel/site-go-back.ts";
import { MAX_STAGED_FILES, MAX_UPLOADS } from "../src/v3/shared/site-data.ts";
import { SITE_CLOSED } from "../src/v3/shared/site-closed.ts";
import { SiteDO } from "../src/v3/site/do.ts";
import { stubAccessCerts } from "./access.ts";
import { remember, usePointInTime } from "./point-in-time.ts";
import {
  UPLOADS,
  add,
  attempts,
  bytesOf,
  file,
  nothingIn,
  object,
  objects,
  problem,
  r2,
  site,
  slow,
  sqlOf,
  uploads,
} from "./site-files.ts";
import { kernel, op, person, setPause, wire } from "./worker.ts";

/** What `site.upload_add` leaves in a Site after each failure: no object without a row, no row without an object. */

beforeEach(() => stubAccessCerts());
afterEach(() => vi.restoreAllMocks());

describe("site.upload_add", () => {
  it("answers with the stored upload when the Site lost its first answer", async () => {
    const { cardId } = await site("add-lost");
    const finish = SiteDO.prototype.finishFile;
    let lost = 0;
    vi.spyOn(SiteDO.prototype, "finishFile").mockImplementation(async function (this: SiteDO, ...args) {
      const result = await finish.apply(this, args);
      if (lost++ === 0) throw new Error("Network connection lost.");
      return result;
    });
    const input = file(cardId, "once");
    const first = await add(input, "once");
    expect([lost, first.ok]).toEqual([2, true]);
    expect(await add(input, "once")).toEqual(first);
    expect(await objects(cardId)).toHaveLength(1);
    expect(await attempts(cardId)).toEqual([]);
  });

  it("keeps the limits of the recipe, and not those of one visitor", async () => {
    const { cardId } = await site("add-limits", {
      uploads: { enabled: true, maxBytes: 4, maxTotalBytes: 6 },
    });
    expect(problem(await add(file(cardId, "12345"), "12345"))).toContain("at most 4 bytes");
    await nothingIn(cardId);
    // One visitor sends at most four files at a time. A move may send more.
    const bodies = Array.from({ length: 6 }, () => slow(1));
    const calls = bodies.map(({ readable }, n) => add(file(cardId, String(n), { id: `n${n}` }), readable));
    await vi.waitFor(async () => expect(await attempts(cardId)).toHaveLength(6), { timeout: 5000 });
    for (const [n, { writer }] of bodies.entries()) {
      await writer.write(bytesOf(String(n)));
      await writer.close();
    }
    expect((await Promise.all(calls)).map(problem)).toEqual(Array(6).fill("ok"));
    expect(problem(await add(file(cardId, "x"), "x"))).toContain("storage quota");
    expect(await objects(cardId)).toHaveLength(6);
    expect(await attempts(cardId)).toEqual([]);

    await sqlOf(cardId, (sql) =>
      sql.exec("UPDATE site_usage SET bytes = 0, items = ? WHERE scope = ''", MAX_UPLOADS),
    );
    expect(problem(await add(file(cardId, "x"), "x"))).toContain(`${MAX_UPLOADS} uploads`);
    expect(await objects(cardId)).toHaveLength(6);
  });

  it("removes a file when the Site filled up while it arrived", async () => {
    const { cardId } = await site("add-filled", { uploads: { enabled: true, maxTotalBytes: 4 } });
    const { readable, writer } = slow(4);
    const call = add(file(cardId, "late"), readable);
    await vi.waitFor(async () => expect(await attempts(cardId)).toHaveLength(1), { timeout: 5000 });
    expect((await add(file(cardId, "x", { id: "two" }), "x")).ok).toBe(true);
    await writer.write(bytesOf("late"));
    await writer.close();
    expect(problem(await call)).toContain("storage quota");
    expect(await uploads(cardId)).toMatchObject([{ id: "two" }]);
    expect(await objects(cardId)).toHaveLength(1);
    expect(await attempts(cardId)).toEqual([]);
  });

  it("asks again for the limits before it repeats a lost call", async () => {
    const { cardId } = await site("add-repeats");
    const lost = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    vi.spyOn(SiteDO.prototype, "finishFile").mockImplementationOnce(async () => {
      reached.resolve();
      await lost.promise;
      throw new Error("Network connection lost.");
    });
    const call = add(file(cardId, "late"), "late");
    await reached.promise;
    const smaller = { uploads: { enabled: true, maxBytes: 1 } };
    expect((await op("site.configure", { cardId, active: smaller })).ok).toBe(true);
    lost.resolve();
    expect(problem(await call)).toContain("at most 1 bytes");
    expect(await uploads(cardId)).toEqual([]);
    // Nobody knows whether the first call arrived, so the object keeps its record until the clean-up.
    expect(await attempts(cardId)).toMatchObject([{ object: (await objects(cardId))[0] }]);
  });

  it("leaves places for visitors, and frees the place of a call whose answer got lost", async () => {
    const { cardId } = await site("add-places");
    const stage = SiteDO.prototype.stageFile;
    const lost = vi.spyOn(SiteDO.prototype, "stageFile").mockImplementation(async function (
      this: SiteDO,
      ...args
    ) {
      await stage.apply(this, args);
      throw new Error("Network connection lost.");
    });
    expect(problem(await add(file(cardId, "x"), "x"))).toMatch(/^internal/);
    lost.mockRestore();
    await nothingIn(cardId);

    const { url: _, ...stored } = (await add(file(cardId, "x"), "x")).data!;
    const another = (n: number) => ({ ...stored, id: `n${n}`, r2Key: `n${n}` }) as never;
    const answers = [];
    for (let n = 0; n <= MAX_STAGED_FILES; n++)
      answers.push(await object(cardId).stageFile(another(n), 1000));
    expect(answers).toEqual([...Array(MAX_STAGED_FILES).fill("ready"), "busy"]);
    const visitor = { scope: "s", id: "v", quota: { principalId: "ana" } } as never;
    expect(await object(cardId).stageUpload(visitor, another(99), 1000)).not.toMatch(/^(busy|full)$/);
  });

  it("stores nothing when the size or the SHA-256 differs from what the call named", async () => {
    const { cardId } = await site("add-differs");
    const input = file(cardId, "right");
    expect(problem(await add(input, "wrong"))).toMatch(/^invalid: The SHA-256 of the body is/);
    await nothingIn(cardId);
    expect(problem(await add({ ...input, sizeBytes: 9 }, "right"))).toBe(
      "invalid: The body has 5 of the 9 bytes that it named.",
    );
    await nothingIn(cardId);
    // Every byte that the bucket waits for arrives before the one too many.
    const { readable, writer } = slow(6);
    const long = add(input, readable);
    await writer.write(bytesOf("right"));
    await writer.write(bytesOf("!"));
    await writer.close().catch(() => undefined);
    expect(problem(await long)).toBe("invalid: The body has more than the 5 bytes that it named.");
    await nothingIn(cardId);
    expect(problem(await add({ ...input, sizeBytes: 0 }, ""))).toMatch(/^invalid/);
    expect((await add(input, "right")).ok).toBe(true);
  });

  it("stores nothing when the connection breaks in the middle", async () => {
    const { cardId } = await site("add-breaks");
    const { readable, writer } = slow(10);
    const call = add(file(cardId, "0123456789"), readable).catch((error: unknown) => error);
    await writer.write(bytesOf("01234"));
    await vi.waitFor(async () => expect(await attempts(cardId)).toHaveLength(1), { timeout: 5000 });
    await writer.abort(new Error("The connection broke."));
    await call;
    await vi.waitFor(() => nothingIn(cardId), { timeout: 5000 });
    expect((await add(file(cardId, "0123456789"), "0123456789")).ok).toBe(true);
  });

  it("removes the object after a failure of the bucket, and a later upload removes what stayed", async () => {
    const { cardId } = await site("add-bucket");
    const put = r2().put;
    vi.spyOn(r2(), "put").mockImplementation(async function (this: R2Bucket, ...args: unknown[]) {
      await Reflect.apply(put, this, args);
      throw new Error("The reply of the bucket got lost.");
    } as never);
    const input = file(cardId, "bytes");
    expect(problem(await add(input, "bytes"))).toMatch(/^internal: .*Send it again/);
    await nothingIn(cardId);

    const broken = vi.spyOn(r2(), "delete").mockRejectedValue(new Error("The bucket is down."));
    expect(problem(await add(input, "bytes"))).toMatch(/^internal/);
    // The attempt stays, so the object has a record that names it.
    const [left] = await attempts(cardId);
    expect(left).toMatchObject({ started: 0 });
    expect(await objects(cardId)).toEqual([left!["object"]]);
    expect(await uploads(cardId)).toEqual([]);
    broken.mockRestore();
    vi.mocked(r2().put).mockRestore();
    expect((await add({ ...input, id: "two" }, "bytes")).ok).toBe(true);
    expect(await objects(cardId)).not.toContain(left!["object"]);
    expect(await objects(cardId)).toHaveLength(1);
    expect(await attempts(cardId)).toEqual([]);
  });

  it("leaves a record for the object when the Site stops answering, and a later upload removes it", async () => {
    const { cardId } = await site("add-silent");
    const finish = vi.spyOn(SiteDO.prototype, "finishFile").mockRejectedValue(new Error("No answer."));
    expect(problem(await add(file(cardId, "gone"), "gone"))).toMatch(/^internal/);
    const [left] = await attempts(cardId);
    expect(await objects(cardId)).toEqual([left!["object"]]);
    finish.mockRestore();
    await sqlOf(cardId, (sql) =>
      sql.exec("UPDATE site_receipts_uploads SET started = ?", Date.now() - 3_600_001),
    );
    expect((await add(file(cardId, "gone"), "gone")).ok).toBe(true);
    expect(await objects(cardId)).not.toContain(left!["object"]);
    expect(await objects(cardId)).toHaveLength(1);
    expect(await attempts(cardId)).toEqual([]);
  });

  it.each([
    ["is deleted", "gone", (cardId: string) => op("card.delete", { cardId }), /^not-found/],
    [
      "stops taking uploads",
      "off",
      (cardId: string) => op("site.configure", { cardId, active: { state: true } }),
      /takes no uploads/,
    ],
  ])("stores nothing in a Site that %s while the file arrives", async (_, name, change, refusal) => {
    const { cardId } = await site(`add-mid-${name}`);
    const { readable, writer } = slow(4);
    const call = add(file(cardId, "late"), readable);
    await vi.waitFor(async () => expect(await attempts(cardId)).toHaveLength(1), { timeout: 5000 });
    expect((await change(cardId)).ok).toBe(true);
    await writer.write(bytesOf("late"));
    await writer.close();
    expect(problem(await call)).toMatch(refusal);
    await nothingIn(cardId);
  });

  it("stores nothing for a caller who loses the access while the file arrives", async () => {
    const { cardId } = await site("add-mid-access");
    const email = "leaves-add@example.com";
    const wireId = await wire(cardId, await person(email), "control");
    const { readable, writer } = slow(4);
    const call = add(file(cardId, "late"), readable, email);
    await vi.waitFor(async () => expect(await attempts(cardId)).toHaveLength(1), { timeout: 5000 });
    expect((await op("wire.delete", { wireId })).ok).toBe(true);
    await writer.write(bytesOf("late"));
    await writer.close();
    expect(problem(await call)).toMatch(/^refused/);
    await nothingIn(cardId);
  });

  it("stores nothing when kitshn is paused while the file arrives", async () => {
    const { cardId } = await site("add-mid-pause");
    const { readable, writer } = slow(4);
    const call = add(file(cardId, "late"), readable);
    await vi.waitFor(async () => expect(await attempts(cardId)).toHaveLength(1), { timeout: 5000 });
    await setPause("pause");
    try {
      await writer.write(bytesOf("late"));
      await writer.close();
      expect(problem(await call)).toMatch(/^refused: kitshn paused/);
      await nothingIn(cardId);
    } finally {
      await setPause("off");
    }
  });

  it("stores nothing in a Site that goes back in time, before or while the file arrives", async () => {
    usePointInTime();
    SiteGoBacks.admissionMs = 0;
    const { cardId } = await site("add-back", { ...UPLOADS, state: true });
    expect((await op("site.kv_set", { cardId, key: "state", value: "then" })).ok).toBe(true);
    const then = await remember(cardId);
    const { readable, writer } = slow(4);
    const call = add(file(cardId, "late"), readable);
    await vi.waitFor(async () => expect(await attempts(cardId)).toHaveLength(1), { timeout: 5000 });
    // The app stays closed until the test lets it go on.
    const closed = Promise.withResolvers<void>();
    const goBack = SiteDO.prototype.goBack;
    vi.spyOn(SiteDO.prototype, "goBack").mockImplementation(async function (this: SiteDO, step) {
      if (step.step === "restore") await closed.promise;
      return goBack.call(this, step);
    });
    const back = await op("passkey/site.go_back", { cardId, to: new Date(then).toISOString() });
    expect(problem(back)).toBe("ok");
    expect(problem(await add(file(cardId, "x"), "x"))).toMatch(/^offline: The app changes its time/);
    expect(problem(await op("site.upload_read", { cardId, id: "one" }))).toMatch(/^offline/);
    await writer.write(bytesOf("late"));
    await writer.close();
    expect(problem(await call)).toMatch(/^offline: The app changes its time/);
    expect(await objects(cardId)).toEqual([]);
    closed.resolve();
    await vi.waitFor(
      async () => expect((await op("site.time", { cardId })).data).toMatchObject({ last: { state: "open" } }),
      { timeout: 15_000, interval: 50 },
    );
    await nothingIn(cardId);
    expect((await add(file(cardId, "late"), "late")).ok).toBe(true);
  });

  it("stores nothing when the app closes after the kernel let the call in", async () => {
    const { cardId } = await site("add-closes");
    for (const step of ["stageFile", "finishFile"] as const) {
      const closed = vi.spyOn(SiteDO.prototype, step).mockRejectedValue(new Error(SITE_CLOSED));
      expect(problem(await add(file(cardId, "late"), "late"))).toMatch(/^offline: The app changes its time/);
      expect(closed).toHaveBeenCalledOnce();
      closed.mockRestore();
      await nothingIn(cardId);
    }
  });

  it("refuses a Site without uploads, a Site on a machine and a paused kitshn", async () => {
    const { cardId } = await site("add-off", { state: true });
    expect(problem(await add(file(cardId, "x"), "x"))).toMatch(/^invalid: .*takes no uploads/);
    await nothingIn(cardId);
    await runInDurableObject(kernel(), (_, { storage: { sql } }) => {
      const base = { roomId: PRIVATE_ROOM_ID, body: {} };
      putCard(sql, legacyCard({ ...base, id: "files-box", kind: "place", placeId: null }));
      putCard(sql, legacyCard({ ...base, id: "files-site", kind: "site", placeId: "files-box" }));
      expect(getCard(sql, "files-site")?.placeId).toBe("files-box");
    });
    expect((await op("site.configure", { cardId: "files-site", active: UPLOADS })).ok).toBe(true);
    expect(problem(await add(file("files-site", "x"), "x"))).toContain("runs on a machine");
    const paused = await site("add-paused");
    await setPause("pause");
    try {
      expect(problem(await add(file(paused.cardId, "x"), "x"))).toMatch(/^paused/);
    } finally {
      await setPause("off");
    }
    await nothingIn(paused.cardId);
  });
});
