import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import type { V3Env } from "../src/v3/worker.ts";
import { libraryUpload, singleFileKey } from "../src/v3/kernel/library.ts";
import { replaceLibraryFile } from "../src/v3/kernel/library-replacement.ts";
import { publishFirstFile, siteFileWrites } from "../src/v3/kernel/site-file.ts";
import { sha256Hex } from "../src/v3/kernel/parity.ts";

const worker = env as unknown as V3Env;
const bucket = worker.BUCKET!;
const body = (text = "new") => new Response(text).body!;
const contentType = "text/plain";

function fixture(test: (sql: SqlStorage, id: string) => Promise<void>) {
  const id = crypto.randomUUID();
  return runInDurableObject(worker.KITSHN.getByName(id), async (_, durable) => {
    const sql = durable.storage.sql;
    expect(libraryUpload(sql, id, null)).toBeNull();
    sql.exec(`CREATE TABLE library (id TEXT PRIMARY KEY, kind TEXT, file_name TEXT, size INTEGER, content_type TEXT,
      current_slot INTEGER, previous_size INTEGER, previous_type TEXT)`);
    sql.exec("CREATE TABLE library_addresses (kind TEXT, name TEXT, item_id TEXT)");
    sql.exec(
      "INSERT INTO library VALUES (?, 'file','report.txt',3,'text/csv',0,NULL,NULL), ('page','page',NULL,1,'text/html',0,NULL,NULL)",
      id,
    );
    sql.exec("INSERT INTO library_addresses VALUES ('file','friendly',?)", id);
    expect(libraryUpload(sql, "page", null)).toBeNull();
    await bucket.put(singleFileKey(sql, id, "report.txt"), "old");
    await test(sql, id);
  });
}

const upload = (sql: SqlStorage, id: string) => libraryUpload(sql, id, "files.example.com")!;
const live = async (sql: SqlStorage, id: string) =>
  (await bucket.get(singleFileKey(sql, id, "report.txt")))?.text();
const expected = async () => ({ expectedRevision: 0, size: 3, sha256: await sha256Hex("new"), contentType });

it("verifies the R2 stream, then activates once at the same address", () =>
  fixture(async (sql, id) => {
    const target = upload(sql, id);
    const check = vi.fn(() => {
      expect(singleFileKey(sql, id, "report.txt")).not.toEqual(target.key);
      return true;
    });
    expect(await replaceLibraryFile(target, bucket, body(), await expected(), check)).toEqual({
      key: target.key,
      revision: 1,
      address: "https://files.example.com/friendly/report.txt",
    });
    expect(check).toHaveBeenCalledOnce();
    expect(await live(sql, id)).toBe("new");
    expect(upload(sql, id).revision).toBe(1);
    expect(sql.exec("SELECT previous_type,content_type FROM library WHERE id=?", id).one()).toEqual({
      previous_type: "text/csv",
      content_type: contentType,
    });
  }));

it("keeps live bytes when R2 rejects changed bytes or reports a different size", () =>
  fixture(async (sql, id) => {
    const target = upload(sql, id);
    const check = vi.fn(() => true);
    const plan = await expected();
    await expect(replaceLibraryFile(target, bucket, body("bad"), plan, check)).rejects.toThrow(/SHA-256/);
    await expect(replaceLibraryFile(target, bucket, body(), { ...plan, size: 4 }, check)).rejects.toThrow(
      /size/,
    );
    expect(check).not.toHaveBeenCalled();
    expect(await bucket.head(target.key)).toBeNull();
    expect(await live(sql, id)).toBe("old");
    expect(upload(sql, id).revision).toBe(0);
  }));

it("rejects stale preparations after two direct activations before writing and at switch", () =>
  fixture(async (sql, id) => {
    const stale = upload(sql, id);
    for (const text of ["one", "two"]) {
      const direct = upload(sql, id);
      await bucket.put(direct.key, text);
      expect(direct.activate(3, contentType)).toBe(true);
    }
    expect(upload(sql, id).revision).toBe(2);
    expect(stale.activate(3, contentType)).toBe(false);
    for (const target of [stale, upload(sql, id)])
      await expect(replaceLibraryFile(target, bucket, body(), await expected(), () => true)).rejects.toThrow(
        /revision/,
      );
    expect(await (await bucket.get(stale.key))?.text()).toBe("one");
    expect(await live(sql, id)).toBe("two");
  }));

it("never deletes a slot that became active or was reused before cleanup", () =>
  fixture(async (sql, id) => {
    const plan = await expected();
    for (const switches of [1, 2]) {
      const target = upload(sql, id);
      await expect(
        replaceLibraryFile(target, bucket, body(), { ...plan, expectedRevision: target.revision }, () => {
          for (let i = 0; i < switches; i++) expect(upload(sql, id).activate(3, contentType)).toBe(true);
          return true;
        }),
      ).rejects.toThrow(/changed/);
      expect(await bucket.head(target.key)).not.toBeNull();
    }
  }));

it("fails closed on revoked authority and leaves failed cleanup for safe overwrite", () =>
  fixture(async (sql, id) => {
    const target = upload(sql, id);
    const plan = await expected();
    const cleanup = vi.fn(async () => {
      throw new Error("unavailable");
    });
    await expect(
      replaceLibraryFile(
        target,
        { put: bucket.put.bind(bucket), delete: cleanup },
        body(),
        plan,
        () => false,
      ),
    ).rejects.toThrow(/Inactive/);
    expect(await live(sql, id)).toBe("old");
    expect(upload(sql, id).revision).toBe(0);
    await replaceLibraryFile(
      upload(sql, id),
      bucket,
      body("yes"),
      { ...plan, sha256: await sha256Hex("yes") },
      () => true,
    );
    expect(await live(sql, id)).toBe("yes");
    expect(cleanup).toHaveBeenCalledOnce();
  }));

it("reads legacy revisions without writes and requires R2 checksum evidence", () =>
  fixture(async (sql, id) => {
    const columns = () => sql.exec("PRAGMA table_info(library)").toArray();
    const before = columns();
    const target = upload(sql, id);
    expect(target.revision).toBe(0);
    expect(columns()).toEqual(before);
    const check = vi.fn(() => true);
    const plan = await expected();
    for (const checksums of [{}, { sha256: new ArrayBuffer(32) }]) {
      await expect(
        replaceLibraryFile(
          target,
          {
            async put(key, stream, options) {
              expect(options.sha256).toBe(plan.sha256);
              const result = await bucket.put(key, stream, options);
              return { size: result.size, checksums };
            },
            delete: (key) => bucket.delete(key),
          },
          body(),
          plan,
          check,
        ),
      ).rejects.toThrow(/SHA-256/);
    }
    expect(check).not.toHaveBeenCalled();
    expect(await live(sql, id)).toBe("old");
    expect(await bucket.head(target.key)).toBeNull();
  }));

it("preserves the predecessor on a disconnected stream or a throwing authority check", () =>
  fixture(async (sql, id) => {
    const target = upload(sql, id);
    const plan = await expected();
    const check = vi.fn(() => {
      throw new Error("Access revoked");
    });
    await expect(
      replaceLibraryFile(
        target,
        {
          async put() {
            throw new Error("Disconnected");
          },
          delete: (key) => bucket.delete(key),
        },
        body(),
        plan,
        check,
      ),
    ).rejects.toThrow(/could not confirm/);
    expect(check).not.toHaveBeenCalled();
    await expect(replaceLibraryFile(target, bucket, body(), plan, check)).rejects.toThrow("Access revoked");
    expect(await bucket.head(target.key)).toBeNull();
    expect(await live(sql, id)).toBe("old");
    expect(upload(sql, id).revision).toBe(0);
  }));

it("keeps a first upload outside the served R2 key until the final access check", async () => {
  const id = crypto.randomUUID();
  await runInDurableObject(worker.KITSHN.getByName(id), async (_, durable) => {
    const sql = durable.storage.sql;
    const writes = siteFileWrites(sql, id);
    const logical = singleFileKey(sql, id, "report.txt");
    const plan = { ...(await expected()), key: logical };
    const before = () => {
      expect(singleFileKey(sql, id, "report.txt")).toBe(logical);
      expect(writes.state().staging).toMatch(/^site-files\//);
      return false;
    };
    await expect(publishFirstFile(bucket, writes, body(), plan, before)).rejects.toThrow(/access changed/);
    expect((await bucket.list({ prefix: writes.prefix })).objects).toHaveLength(0);
    await expect(publishFirstFile(bucket, writes, body("bad"), plan, () => true)).rejects.toThrow(/SHA-256/);
    expect(await bucket.head(logical)).toBeNull();
    await expect(publishFirstFile(bucket, writes, body(), plan, () => true)).resolves.toMatchObject({
      revision: 1,
      key: logical,
    });
    expect(await live(sql, id)).toBe("new");
    expect(await bucket.head(logical)).toBeNull();
    expect(singleFileKey(sql, id, "other.txt")).toBe("files/" + id + "/other.txt");
  });
});
