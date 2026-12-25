// One behavior suite for the Worker, Bun and local try. The host supplies the identity and transport.
import type { ActiveConfig, RowWrite, RowWriteResult } from "@kitshn/core/active-site";
import { expect, vi } from "vitest";
import type { SiteData } from "../src/v3/shared/site-data.ts";

/** Recreate the previous storage layout before opening a database with the new adapter. */
export function removeUsageSchema(run: (statement: string) => void) {
  for (const trigger of ["site_row_added", "site_row_removed", "site_upload_added", "site_upload_removed"])
    run(`DROP TRIGGER ${trigger}`);
  run("DROP TABLE site_usage");
}

export function removeRevisions(run: (sql: string) => void) {
  for (const table of ["rows", "kv"]) {
    for (const event of ["INSERT", "UPDATE"]) run("DROP TRIGGER site_" + table + "_revision_" + event);
    run("ALTER TABLE " + table + " DROP COLUMN revision");
  }
}

export async function checkDiskQuotas(
  open: () => Promise<{
    data: SiteData;
    writeRow(write: RowWrite): Promise<RowWriteResult>;
    close(): Promise<void> | void;
  }>,
) {
  const legacy = await open();
  try {
    legacy.data.sql.all("DROP TRIGGER site_upload_referenced");
    legacy.data.sql.all("DROP TABLE site_receipts_uploads");
    removeUsageSchema((text) => legacy.data.sql.all(text));
    removeRevisions((text) => legacy.data.sql.all(text));
    legacy.data.sql.all("INSERT INTO rows VALUES ('items','old','{}',1,'a',1,1)");
    legacy.data.sql.all("INSERT INTO uploads VALUES ('file','k','name','text/plain',5,'a',1)");
  } finally {
    await legacy.close();
  }
  const db = await open();
  try {
    const { data } = db;
    const caller = { level: "use", principalId: "a" } as const;
    const guard = { caller, read: "view", allow: "use" } as const;
    const base = { collection: "items", guard, ifMatch: null, indexes: [] };
    const count = () => data.sql.all("SELECT items FROM site_usage WHERE scope='items'")[0]?.["items"];
    expect(data.writeRow({ ...base, change: { kind: "create", id: "second", data: {} } }).ok).toBe(true);
    const view = {
      collection: "items",
      principalId: "a",
      scope: "own",
      indexes: [],
      where: [],
      sort: { by: "updatedAt", dir: "asc" },
      limit: 1,
      includeTotal: true,
    } as const;
    const first = data.listRows({ ...view, cursor: null });
    if ("problem" in first) throw Error(first.problem);
    expect(first).toMatchObject({ rows: [{ id: "old" }], total: 2, cursor: expect.any(String) });
    expect(data.listRows({ ...view, cursor: first.cursor })).toMatchObject({
      rows: [{ id: "second" }],
      total: 2,
      cursor: null,
    });
    data.sql.all("UPDATE rows SET updated_at=2 WHERE id='old'");
    expect(data.listRows({ ...view, cursor: first.cursor })).toHaveProperty("problem");
    expect(count()).toBe(2);
    const shape = { fields: { title: { type: "string" } } } as const;
    expect(data.checkShapes({ items: shape })).toContain("data.title");
    expect(data.checkShapes({ other: shape })).toBeNull();
    expect(data.writeRow({ ...base, shape, change: { kind: "create", id: "bad", data: {} } })).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(count()).toBe(2);
    const scope = { collection: "items", site: "board", origin: "https://board.example.com", actor: "a" };
    const request = { scope, id: data.issueRequest(scope).id };
    const write = { ...base, request, change: { kind: "create", id: "third", data: {} } } as const;
    const broadcast = vi.spyOn(data, "rowCreated");
    data.sql.all(
      "CREATE TRIGGER fail_receipt BEFORE INSERT ON site_receipts BEGIN SELECT RAISE(ABORT,'receipt failed'); END",
    );
    await expect(db.writeRow(write)).rejects.toThrow("receipt failed");
    expect(data.getRow("items", "third")).toBeNull();
    expect(count()).toBe(2);
    expect(broadcast).not.toHaveBeenCalled();
    const original = data.getRow("items", "second")!;
    const patchScope = { ...scope, collection: "patch:items" };
    const patchRequest = { scope: patchScope, id: data.issueRequest(patchScope).id };
    const patch = {
      ...base,
      request: patchRequest,
      change: { kind: "patch", id: "second", patch: { title: "one" } },
      ifMatch: { kind: "revision", revision: original.revision! },
    } as const;
    await expect(db.writeRow(patch)).rejects.toThrow("receipt failed");
    expect(data.getRow("items", "second")).toEqual(original);
    const uploadScope = { ...scope, collection: "upload:" };
    const fileRequest = { scope: uploadScope, id: data.issueRequest(uploadScope).id };
    const attempt = { ...data.getUpload("file")!, id: "attempt", r2Key: "pending/a.txt" };
    expect(data.stageUpload(fileRequest, attempt, 10)).toBe("ready");
    expect(() => data.finishUpload(fileRequest, attempt, "digest", 10)).toThrow("receipt failed");
    expect(data.getUpload(attempt.id)).toBeNull();
    expect(data.uploadStats()).toEqual({ count: 1, totalBytes: 5 });
    expect(data.receipt(uploadScope, fileRequest.id)).toBeNull();
    data.sql.all("DROP TRIGGER fail_receipt");
    // A sweeper has fenced the original attempt. Its late response cannot commit or unlink the retry.
    data.sql.all("UPDATE site_receipts_uploads SET started=1");
    expect(data.retireUploads([])).toEqual(["pending/a.txt"]);
    expect(data.finishUpload(fileRequest, attempt, "digest", 10)).toBe("invalid");
    data.retireUploads(["pending/a.txt"]);
    const retry = { ...attempt, id: "winner", r2Key: "committed/a.txt" };
    expect(data.stageUpload(fileRequest, retry, 10)).toBe("ready");
    expect(data.finishUpload(fileRequest, retry, "digest", 10)).toEqual(retry);
    expect(data.finishUpload(fileRequest, attempt, "digest", 10)).toEqual(retry);
    expect(data.retireUploads([])).toEqual([]);
    data.sql.all(`UPDATE rows SET data_json='{"file":"winner"}' WHERE id='old'`);
    expect(() => data.sql.all("DELETE FROM uploads WHERE id='winner'")).toThrow("references");
    expect(data.deleteUpload(retry.id, "author", caller)).toEqual({ ok: false, reason: "attached" });
    data.sql.all(`UPDATE rows SET data_json='{}' WHERE id='old'`);
    expect(data.deleteUpload(retry.id, "author", caller).ok).toBe(true);
    expect(data.retireUploads([])).toEqual(["committed/a.txt"]);
    data.retireUploads(["committed/a.txt"]);
    expect(await db.writeRow(patch)).toMatchObject({ ok: true, row: { version: 2 } });
    expect(await db.writeRow(patch)).toMatchObject({ ok: true, replayId: "second" });
    const second = data.getRow("items", "second")!;
    const deleteScope = { ...scope, collection: "delete:items" };
    const remove = {
      ...base,
      request: { scope: deleteScope, id: data.issueRequest(deleteScope).id },
      change: { kind: "delete", id: "second" },
      ifMatch: { kind: "revision", revision: second.revision! },
    } as const;
    expect(data.syncIndexes([{ collection: "items", where: ["title"], sort: "createdAt" }])).toBe(true);
    expect(
      data.listRows({
        ...view,
        cursor: null,
        sort: { by: "createdAt", dir: "desc" },
        where: [{ field: "title", value: "one" }],
        compoundIndexes: [{ where: ["title"], sort: "createdAt" }],
      }),
    ).toMatchObject({ rows: [second] });
    expect(await db.writeRow(write)).toMatchObject({ ok: true, row: { id: "third" } });
    expect(await db.writeRow(write)).toMatchObject({ ok: true, replayId: "third" });
    expect(broadcast).toHaveBeenCalledTimes(1);
    broadcast.mockRestore();
    expect(data.writeRow({ ...base, change: { kind: "delete", id: "third" } }).ok).toBe(true);
    expect((await db.writeRow(remove)).ok).toBe(true);
    expect(await db.writeRow(remove)).toMatchObject({ ok: true, replayId: "second" });
    expect(data.receipt(deleteScope, remove.request.id)).toMatchObject({ action: "delete", id: "second" });
    expect(count()).toBe(1);
    expect(data.recordUpload({ ...data.getUpload("file")!, id: "second" }, 9)).toBe("quota");
    expect(data.deleteUpload("file", "author", caller).ok).toBe(true);
    expect(data.uploadStats()).toEqual({ count: 0, totalBytes: 0 });
    const row = data.getRow("items", "old")!;
    expect(row.revision).toMatch(/^r[0-9a-f]{32}$/);
    const kv = {
      scope: "shared",
      key: "test",
      by: "a",
      ifMatch: null,
      change: { kind: "put", value: 1 },
    } as const;
    expect(data.write(kv).ok).toBe(true);
    const current = data.read("shared", "test")!;
    const snapshot = data.exportSite()!;
    expect(snapshot.rows[0]).not.toHaveProperty("revision");
    expect(snapshot.kv[0]).not.toHaveProperty("revision");
    expect(data.importSite({ version: 1, kv: snapshot.kv })).toBeNull();
    expect(data.write({ ...kv, ifMatch: { kind: "revision", revision: current.revision! } })).toMatchObject({
      ok: false,
      reason: "conflict",
    });
    expect(data.getRow("items", "old")?.revision).toBe(row.revision);
    expect(data.importSite({ version: 1, rows: [row, { ...row, id: "added" }] })).toBeNull();
    expect(count()).toBe(2);
    expect(
      data.writeRow({
        ...base,
        change: { kind: "delete", id: row.id },
        ifMatch: { kind: "revision", revision: row.revision! },
      }),
    ).toMatchObject({ ok: false, reason: "conflict" });
    const before = data.getRow("items", "old")!.revision;
    data.sql.all("UPDATE rows SET version=version+1 WHERE id='old'");
    expect(data.getRow("items", "old")?.revision).not.toBe(before);
    data.sql.all("CREATE TRIGGER fail_restore BEFORE INSERT ON rows BEGIN SELECT RAISE(ABORT,'stop'); END");
    expect(() => data.importSite({ version: 1, rows: [row] })).toThrow();
    expect(count()).toBe(2);
    expect(data.getRow("items", "added")).not.toBeNull();
    expect(data.runQuery("SELECT * FROM site_usage", {})).toHaveProperty("problem");
  } finally {
    await db.close();
  }
}

export const testConfig = {
  state: true,
  kv: true,
  live: true,
  uploads: { enabled: true },
  collections: {
    notes: { rules: { create: "control" } },
    locked: { rules: { create: "none" }, createRateLimit: { max: 1, windowSec: 60 } },
    requests: {
      rules: { create: "view" },
      createRateLimit: { max: 2, windowSec: 60 },
      maxCreateBodyBytes: 2,
    },
  },
  queries: { staff: { level: "control", sql: "SELECT 1 AS one" } },
} satisfies ActiveConfig;

/** Exercise real socket adapters with one anonymous choice and its server echo. */
export async function checkTable(socket: WebSocket) {
  const messages: unknown[] = [];
  try {
    socket.addEventListener("message", (event) => {
      messages.push(JSON.parse(String(event.data)));
      if (messages.length === 1) socket.send(JSON.stringify({ type: "pick", choice: 42 }));
    });
    await expect.poll(() => messages.length).toBe(2);
    const id = (messages[0] as { self: string }).self;
    expect(id).toEqual(expect.any(String));
    expect(messages).toEqual(
      [0, 42].map((choice) => ({ type: "table", self: id, players: [{ id, choice }] })),
    );
  } finally {
    socket.close();
  }
}

export const machineConfig = {
  kv: true,
  live: true,
  uploads: { enabled: true },
  collections: { notes: { rules: { update: "author", delete: "author" } } },
  queries: { mine: { level: "use", sql: "SELECT id FROM rows WHERE created_by = :me" } },
} satisfies ActiveConfig;

/**
 * What a script on a machine does with a Site through the loopback mesh, as docs/user/active-sites.md shows it. The
 * host sends each call the way that the daemon does, or through the mesh itself. `self` is the Member of the machine.
 */
export async function checkScript(
  self: string,
  origin: string,
  send: (path: string, init?: RequestInit) => Promise<Response>,
) {
  const call = async (path: string, status: number, init: RequestInit = {}) => {
    const response = await send("/_kitshn/" + path, init);
    const text = await response.text();
    expect([response.status, text], `${init.method ?? "GET"} ${path}`).toEqual([status, expect.anything()]);
    return text.startsWith("{") ? JSON.parse(text) : text;
  };
  const write = (method: string, body: unknown, more: Record<string, string> = {}): RequestInit => ({
    method,
    headers: { origin, "x-kitshn-requested": "1", "content-type": "application/json", ...more },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(await call("me", 200)).toMatchObject({
    signedIn: true,
    kind: "place",
    principalId: self,
    level: "use",
    canControl: false,
  });
  const row = await call("data/notes", 201, write("POST", { title: "one" }));
  expect(row).toMatchObject({ data: { title: "one" }, createdBy: self, version: 1 });
  const at = "data/notes/" + row.id;
  const version = (value: number) => ({ "if-match": `"v${value}"` });
  expect(await call(at, 200, write("PATCH", { title: "two" }, version(1)))).toMatchObject({ version: 2 });
  await call(at, 409, write("PATCH", { title: "late" }, version(1)));
  await call(at, 409, write("DELETE", undefined, version(1)));
  expect(await call("data/notes", 200)).toMatchObject({ rows: [{ data: { title: "two" } }] });
  expect(await call("query/mine", 200)).toMatchObject({ rows: [{ id: row.id }] });
  await call("kv/me/last", 200, write("PUT", 1));
  // The rules against other pages hold for a script too.
  await call("data/notes", 403, { method: "POST", headers: { origin }, body: "{}" });
  await call("data/notes", 403, { method: "POST", headers: { "x-kitshn-requested": "1" }, body: "{}" });
  const file = await call("uploads?filename=a.txt", 201, {
    method: "POST",
    headers: { origin, "x-kitshn-requested": "1", "content-type": "text/plain", "content-length": "5" },
    body: "hello",
  });
  expect(await call("uploads/" + file.id, 200)).toBe("hello");
  await call(at, 204, write("DELETE", undefined, version(2)));
}

export const scenarios = [
  { identity: "anonymous", level: "view", denied: 401 },
  { identity: "view", level: "view", denied: 403 },
  { identity: "use", level: "use", denied: 403 },
  { identity: "owner", level: "control", denied: 403 },
  { identity: "expired", level: null, denied: 403 },
] as const;

export async function checkSite(
  scenario: (typeof scenarios)[number],
  send: (path: string, init: RequestInit) => Promise<Response>,
) {
  const { identity, level, denied } = scenario;
  const owner = level === "control";
  const use = owner || level === "use";
  const call = async (path: string, status: number, method = "GET", body = "{}", action?: string) => {
    const response = await send(
      "/_kitshn/" + path,
      method === "GET"
        ? {}
        : {
            method,
            headers: {
              "x-kitshn-requested": "1",
              ...(action ? { "x-kitshn-request-id": action } : {}),
              "content-type": "application/json",
              "content-length": String(new TextEncoder().encode(body).length),
            },
            body,
          },
    );
    expect(response.status, identity + " " + method + " " + path).toBe(status);
    return response.json();
  };
  expect(await call("me", 200)).toMatchObject({
    level,
    signedIn: identity !== "anonymous",
    canUse: use,
    canControl: owner,
  });
  await call("state", level === null ? denied : 200);
  await call("state", use ? 200 : denied, "PUT");
  await call("kv/me/draft", use ? 200 : denied, "PUT");
  await call("data/notes", owner ? 201 : denied, "POST");
  const action = (await call(
    "recovery/init",
    owner ? 200 : denied,
    "POST",
    JSON.stringify({ collection: "notes" }),
  )) as { id: string };
  if (owner) {
    const ack = await call("recovery/create/notes", 201, "POST", "{}", action.id);
    expect(await call("recovery/create/notes", 200, "POST", "{}", action.id)).toEqual(ack);
    expect(
      await call("recovery/status", 200, "POST", JSON.stringify({ id: action.id, collection: "notes" })),
    ).toEqual(ack);
  }
  if (!owner) {
    await call("recovery/status", denied, "POST", JSON.stringify({ collection: "notes", id: "unknown" }));
    await call("recovery/create/notes", denied, "POST", "{}", "invalid!");
  }
  // The create rule must still refuse the second request before the one-attempt limit applies.
  for (let i = 0; i < 2; i++) await call("data/locked", denied, "POST");
  if (identity === "anonymous") {
    await call("data/requests?id=large", 413, "POST", "{ }");
    await call("data/requests", 201, "POST");
    expect(await call("data/requests?id=next", 429, "POST")).toMatchObject({
      error: { code: "rate-limited" },
    });
    expect(await call("data/requests", 200)).toMatchObject({ rows: [{ data: {} }] });
  }
  const answer = await call("query/staff", owner ? 200 : denied);
  if (owner) expect(answer).toEqual({ rows: [{ one: 1 }], truncated: false });
  await call("uploads", use ? 201 : denied, "POST");
  const csrf = await send("/_kitshn/state", { method: "PUT", body: "{}" });
  expect([csrf.status, await csrf.json()]).toMatchObject([403, { error: { code: "csrf" } }]);
}

/**
 * A compound index changes the plan alone. Compare every indexed page with the same unindexed
 * page across value types that SQLite and JSON treat differently.
 */
export function checkCompoundIndexes(data: SiteData) {
  const long = "a".repeat(80);
  const apple = "🍎".repeat(40);
  const values = [null, 0, 1, 1.5, -1, true, false, "", "0", "1", "true", "null", long + "x", long + "y"];
  values.push(apple + "a", apple + "b", '{"a":1}', "[1]", "é", "e\u0301");
  const stored: unknown[] = [...values, { a: 1 }, [1]];
  let n = 0;
  for (const status of stored)
    for (const priority of [null, 1, ""]) {
      n++;
      data.sql.all(
        "INSERT INTO rows(collection,id,data_json,version,created_by,created_at,updated_at) VALUES ('props',?,?,1,'a',?,?)",
        String(n).padStart(4, "0"),
        JSON.stringify({ status, priority }),
        n,
        (n * 7) % 13,
      );
    }
  const indexes = (["createdAt", "updatedAt"] as const).flatMap((sort) => [
    { collection: "props", where: ["status"], sort },
    { collection: "props", where: ["status", "priority"], sort },
  ]);
  const pages = () =>
    indexes.flatMap((index) =>
      values.flatMap((status) =>
        (["asc", "desc"] as const).map((dir) => {
          const where = [
            { field: "status", value: status },
            ...(index.where.length > 1 ? [{ field: "priority", value: status === "" ? "" : 1 }] : []),
          ];
          const query = {
            collection: "props",
            where,
            sort: { by: index.sort, dir },
            limit: 3,
            includeTotal: true,
            scope: "all",
            principalId: "a",
            indexes: [],
            compoundIndexes: [index],
          } as const;
          const ids: string[] = [];
          let cursor: string | null = null;
          let total: number | undefined;
          do {
            const page = data.listRows({ ...query, cursor });
            if ("problem" in page) throw Error(page.problem);
            ids.push(...page.rows.map((row) => row.id));
            total = page.total;
            cursor = page.cursor;
          } while (cursor);
          return { index: index.where.join() + index.sort, status, dir, ids, total };
        }),
      ),
    );
  const unindexed = pages();
  // Each value matches itself at least once, so a dropped row shows as a difference.
  for (const page of unindexed) expect(page.ids.length, JSON.stringify(page)).toBeGreaterThan(0);
  expect(data.syncIndexes(indexes)).toBe(true);
  expect(
    data.sql.all("SELECT name FROM sqlite_master WHERE type='index' AND name GLOB 'site_compound_*'"),
  ).toHaveLength(indexes.length);
  expect(pages()).toEqual(unindexed);
  expect(data.syncIndexes([])).toBe(true);
}
