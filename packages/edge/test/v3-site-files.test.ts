import { runInDurableObject } from "cloudflare:test";
import { createHash } from "node:crypto";
import { shownFilename, uploadsPrefix } from "@kitshn/core/active-site";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASK_DURATION_HEADER } from "../src/v3/kernel/do.ts";
import { UPLOAD_PART_BYTES } from "../src/v3/plugins/site-files.ts";
import type { SiteDO } from "../src/v3/site/do.ts";
import worker from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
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
  shaOf,
  site,
  slow,
  sqlOf,
  uploads,
  type Answer,
  type File,
} from "./site-files.ts";
import { dev, made, op, person, v3Env, wire } from "./worker.ts";

/** `site.upload_add` and `site.upload_read` through the production Worker, its kernel, the object of a Site and R2. */

type AskView = { text: string; decision: { lines: { kind: string; text: string }[] } };

beforeEach(() => stubAccessCerts());
afterEach(() => vi.restoreAllMocks());

describe("site.upload_add", () => {
  it("stands in the list of kitshn ops, but not among the MCP tools (#801)", async () => {
    await person("list-add@example.com");
    const names = async (params?: object) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params });
      const headers = {
        "content-type": "application/json",
        "cf-access-jwt-assertion": await accessToken("admin-aud", { email: "list-add@example.com" }),
      };
      const request = new Request("https://kit.example.com/mcp", { method: "POST", headers, body });
      const answer = (await (await worker.fetch(request, v3Env)).json()) as {
        result: { tools: { name: string }[] };
      };
      return answer.result.tools.map((tool) => tool.name);
    };
    expect(await names()).not.toContain("site.upload_add");
    expect(await names({ _meta: { "kitshn.com/raw-body": true } })).toContain("site.upload_add");
  });

  it("stores the file with its ID, author and time, and the page serves it under the address of the answer", async () => {
    const { host, cardId } = await site("add-one");
    await wire(cardId, "everyone", "view");
    const answer = await add(file(cardId, "meow", { filename: "../חתול 1.png" }), "meow");
    expect(answer).toEqual({
      ok: true,
      data: {
        id: "one",
        url: "/_kitshn/uploads/one",
        filename: "חתול 1.png",
        contentType: "image/png",
        sizeBytes: 4,
        createdBy: "ana",
        createdAt: 1_700_000_000_000,
      },
    });
    const { url: _, ...listed } = answer.data!;
    expect(await uploads(cardId)).toEqual([listed]);
    const served = await worker.fetch(new Request(`https://${host}/_kitshn/uploads/one`), v3Env);
    expect([served.status, new TextDecoder().decode(await served.arrayBuffer())]).toEqual([200, "meow"]);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(await attempts(cardId)).toEqual([]);
  });

  it("takes the caller, the time and a new ID when the call names none, and nobody for null", async () => {
    const { cardId } = await site("add-defaults");
    const { id: _id, createdBy: _by, createdAt: _at, ...plain } = file(cardId, "a");
    const before = Date.now();
    const first = (await add(plain as File, "a")).data!;
    expect(first).toMatchObject({ createdBy: "owner", id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(first["createdAt"]).toBeGreaterThanOrEqual(before);
    expect((await add(plain as File, "a")).data!["id"]).not.toBe(first["id"]);
    expect((await add(file(cardId, "a", { createdBy: null }), "a")).data).toMatchObject({ createdBy: null });
  });

  it("needs control, and leaves nothing behind for a caller without it", async () => {
    const { cardId } = await site("add-control");
    await wire(cardId, await person("use-add@example.com"), "use");
    expect(problem(await add(file(cardId, "x"), "x", "use-add@example.com"))).toMatch(/^refused: .*control/);
    await nothingIn(cardId);
    expect((await add(file(cardId, "x"), "x")).ok).toBe(true);
    const read = await op("site.upload_read", { cardId, id: "one" }, "use-add@example.com");
    expect(problem(read)).toMatch(/^refused: .*control/);
    // The guide asks for no more than the operations of the copy.
    const limited = "limited-add@example.com";
    await wire(cardId, await person(limited), "control", ["site.export", "site.upload_add"]);
    expect((await add(file(cardId, "y", { id: "two" }), "y", limited)).ok).toBe(true);
    expect((await op("site.export", { cardId }, limited)).ok).toBe(true);
    expect((await op("site.upload_read", { cardId, id: "two" }, limited)).ok).toBe(false);
  });

  it("asks with the Card, the file, the size and the author, and an approval covers exactly these bytes", async () => {
    const { cardId } = await site("add-ask");
    const email = "agent-add@example.com";
    const author = await person(email);
    await made(
      "wire.set",
      {
        wireId: null,
        targetKind: "card",
        targetId: cardId,
        who: author,
        level: "control",
        ops: null,
        needsPasskey: false,
        asks: "owner",
        endsAt: null,
      },
      "wireId",
    );
    const name = 'a.png" for free\nApproved: yes';
    const input = file(cardId, "good", { filename: name });
    const asked = await add(input, "good", email);
    expect(asked.askId).toEqual(expect.any(String));
    const shown = async ({ askId }: Answer) => {
      const view = (await (await dev(`/api/asks/${askId}`)).json()) as AskView;
      expect(view.text).toContain(cardId);
      return view.decision.lines.filter(({ kind }) => kind === "decides").map(({ text }) => text);
    };
    const what = [
      `Name of the file: ${JSON.stringify(name)}, which the app stores as ${JSON.stringify(shownFilename(name))}`,
      "Size: 4 B",
    ];
    expect(await shown(asked)).toEqual([...what, "Author: ana"]);
    const { createdBy: _, ...own } = input;
    expect(await shown(await add(own as File, "good", email))).toEqual([
      ...what,
      expect.stringMatching(new RegExp(`^Author: .*${author}`)),
    ]);
    expect(await shown(await add({ ...input, createdBy: null }, "good", email))).toEqual([
      ...what,
      "The file has no author.",
    ]);

    const approve = (askId: string, duration: string) =>
      op("ask.answer", { askId, answer: "approve", duration, targetScope: "card", opScope: "op" });
    expect((await approve(asked.askId!, "once")).ok).toBe(true);
    // Another digest is another call, and other bytes do not match the digest that was approved.
    const changed = await add({ ...input, sha256: shaOf(bytesOf("evil")) }, "evil", email);
    expect(changed.askId).not.toBe(asked.askId);
    expect(problem(await add(input, "evil", email))).toContain("SHA-256");
    await nothingIn(cardId);

    // One approval for an hour covers a whole move.
    const hour = await add(input, "good", email, { [ASK_DURATION_HEADER]: "1h" });
    expect((await approve(hour.askId!, "1h")).ok).toBe(true);
    expect((await add(input, "good", email)).ok).toBe(true);
    expect((await add(file(cardId, "next", { id: "two" }), "next", email)).ok).toBe(true);
  });

  it("changes nothing for an ID that is there: the same upload answers, and another one is refused", async () => {
    const { cardId } = await site("add-again");
    const input = file(cardId, "same");
    const first = await add(input, "same");
    const kept = await objects(cardId);
    const put = vi.spyOn(r2(), "put");
    // The bytes are not compared, and neither is the time.
    expect(await add({ ...input, createdAt: 5 }, "same")).toEqual(first);
    for (const [field, value] of Object.entries({
      filename: "dog.png",
      contentType: "image/gif",
      sizeBytes: 3,
      createdBy: "bob",
    })) {
      const refused = problem(await add({ ...input, [field]: value }, "same"));
      expect(refused, field).toMatch(/^invalid: .*another upload one/);
      expect(refused).toContain(`(${field})`);
    }
    expect(put).not.toHaveBeenCalled();
    expect(await objects(cardId)).toEqual(kept);
    const { url: _, ...listed } = first.data!;
    expect(await uploads(cardId)).toEqual([listed]);
  });

  it("goes in once when two runs send it at the same moment, also when only one fits", async () => {
    const { cardId } = await site("add-twice", { uploads: { enabled: true, maxTotalBytes: 6 } });
    const input = file(cardId, "race");
    const bodies = [slow(4), slow(4)];
    const calls = bodies.map(({ readable }) => add(input, readable));
    await vi.waitFor(async () => expect(await attempts(cardId)).toHaveLength(2), { timeout: 5000 });
    for (const { writer } of bodies) {
      await writer.write(bytesOf("race"));
      await writer.close();
    }
    const [one, two] = await Promise.all(calls);
    expect(one).toMatchObject({ ok: true, data: { id: "one" } });
    expect(two).toEqual(one);
    expect(await objects(cardId)).toHaveLength(1);
    expect(await uploads(cardId)).toHaveLength(1);
    expect(await attempts(cardId)).toEqual([]);
    expect((await op("site.upload_read", { cardId, id: "one" })).data).toEqual({
      base64: btoa("race"),
      next: null,
    });
  });

  it("starts no work: no event waits and no handler runs, as an upload of a visitor would", async () => {
    const { cardId } = await site("add-quiet", { ...UPLOADS, kv: true });
    const subscriptionId = await made(
      "subscriptions.create",
      {
        on: "site.uploaded",
        where: { subject: cardId },
        handler: { kind: "op", op: "site.kv_set", input: { cardId, key: "seen", value: 1 } },
      },
      "subscriptionId",
    );
    const deliveries = async () => {
      await runAlarm(object(cardId));
      return (await op("deliveries.list", { subscriptionId })).data?.["deliveries"] as unknown[];
    };
    expect((await add(file(cardId, "x"), "x")).ok).toBe(true);
    expect(await sqlOf(cardId, (sql) => sql.exec("SELECT * FROM site_outbox").toArray())).toEqual([]);
    expect(await deliveries()).toEqual([]);
    // The same subscription does run for the upload of a visitor.
    const upload = {
      id: "v",
      r2Key: `${uploadsPrefix(cardId)}v/a`,
      filename: "a",
      contentType: "text/plain",
    };
    await object(cardId).recordUpload({ ...upload, sizeBytes: 1, createdBy: null, createdAt: 1 });
    expect(await deliveries()).toHaveLength(1);
  });

  it("costs one row more than the upload of a visitor", async () => {
    const { cardId } = await site("add-cost");
    const row = (id: string) => ({
      id,
      r2Key: `${uploadsPrefix(cardId)}${id}/a`,
      filename: "a",
      contentType: "text/plain",
      sizeBytes: 1,
      createdBy: null,
      createdAt: 1,
    });
    await runInDurableObject(object(cardId), async (instance: SiteDO, { storage }) => {
      await instance.uploadStats();
      const exec = storage.sql.exec.bind(storage.sql);
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      vi.spyOn(storage.sql, "exec").mockImplementation((query, ...params) => {
        const cursor = exec(query, ...params);
        cursors.push(cursor);
        return cursor;
      });
      const written = () => cursors.splice(0).reduce((sum, cursor) => sum + cursor.rowsWritten, 0);
      await instance.recordUpload(row("visitor"));
      const visitor = written();
      expect(await instance.stageFile(row("file"), 10)).toBe("ready");
      expect(await instance.finishFile(row("file"), 10)).toMatchObject({ id: "file" });
      const added = written();
      await instance.stageFile(row("file"), 10);
      expect({ visitor, added, again: written() }).toEqual({ visitor: 4, added: 5, again: 0 });
    });
  });
});

describe("site.upload_read", () => {
  const stored = async (cardId: string, id: string, bytes: Uint8Array) => {
    const r2Key = `${uploadsPrefix(cardId)}${id}/big.bin`;
    await v3Env.BUCKET!.put(r2Key, bytes);
    const row = { id, r2Key, filename: "big.bin", contentType: "application/octet-stream" };
    await object(cardId).recordUpload({ ...row, sizeBytes: bytes.byteLength, createdBy: null, createdAt: 1 });
    return r2Key;
  };
  const read = (cardId: string, id: string, offset?: number) =>
    op("site.upload_read", { cardId, id, ...(offset === undefined ? {} : { offset }) });

  it("gives the largest allowed upload in parts, and never asks the bucket for more than one", async () => {
    const { cardId } = await site("read-big");
    const bytes = new Uint8Array(100_000_000);
    for (let at = 0; at < bytes.length; at += 65_536) crypto.getRandomValues(bytes.subarray(at, at + 65_536));
    const expected = shaOf(bytes);
    await stored(cardId, "big", bytes);
    const get = vi.spyOn(r2(), "get");
    const hash = createHash("sha256");
    const lengths: number[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const { data }: Answer = await read(cardId, "big", offset);
      const part = Buffer.from(data!["base64"] as string, "base64");
      hash.update(part);
      lengths.push(part.byteLength);
      offset = data!["next"] as number | null;
    }
    expect(hash.digest("hex")).toBe(expected);
    expect(lengths).toHaveLength(Math.ceil(bytes.length / UPLOAD_PART_BYTES));
    expect(Math.max(...lengths)).toBe(4 * 1024 * 1024);
    expect(get.mock.calls.map(([, options]) => (options as { range: R2Range }).range)).toEqual(
      lengths.map((length, n) => ({ offset: n * UPLOAD_PART_BYTES, length })),
    );
  }, 60_000);

  it("says that a part past the end, an unknown upload and a file that is gone are not there", async () => {
    const { cardId } = await site("read-edges");
    const exact = await stored(cardId, "exact", new Uint8Array(UPLOAD_PART_BYTES));
    expect((await read(cardId, "exact")).data?.["next"]).toBeNull();
    for (const offset of [UPLOAD_PART_BYTES, UPLOAD_PART_BYTES + 1])
      expect(problem(await read(cardId, "exact", offset))).toBe(
        `invalid: The upload exact has ${UPLOAD_PART_BYTES} bytes, so no part begins at ${offset}.`,
      );
    expect(problem(await read(cardId, "never"))).toBe(`not-found: No upload never in ${cardId}.`);
    const get = r2().get;
    vi.spyOn(r2(), "get").mockImplementationOnce(async function (this: R2Bucket, key: string) {
      return (await Reflect.apply(get, this, [key, { range: { offset: 0, length: 5 } }])) as R2ObjectBody;
    } as never);
    expect(problem(await read(cardId, "exact"))).toBe(
      "internal: The storage did not give all of the upload exact. Try again.",
    );
    await v3Env.BUCKET!.delete(exact);
    expect(problem(await read(cardId, "exact"))).toBe("not-found: The file of the upload exact is gone.");
  });
});
