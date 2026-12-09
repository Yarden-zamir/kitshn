import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PUBLIC_RATE_LIMIT,
  MAX_HOOKS,
  MAX_PATCH_DEPTH,
  PatchDepthError,
  RETRY_MAX_MS,
  SHARED_SCOPE,
  ActiveConfigSchema,
  MAX_ROWS_PER_COLLECTION,
  activeConfigOf,
  compileQuery,
  downloadsOnly,
  hasActiveFeatures,
  importProblem,
  queryProblem,
  readScope,
  ruleAllows,
  rulesOf,
  safeContentType,
  safeFilename,
  sortBy,
  sqlProblem,
  hookBody,
  hookPathProblem,
  ipBucket,
  keyProblem,
  mergePatch,
  parseHop,
  parseIfMatch,
  personalScope,
  rateLimitOf,
  receives,
  retryDelayMs,
  takeTurnstile,
  type HookConfig,
  type Json,
} from "./active-site.ts";

describe("Active Site helpers", () => {
  it("merges an RFC 7396 patch without touching sibling keys or the prototype, and caps nesting depth", () => {
    const target: Json = { a: 1, nested: { keep: true, drop: 1 }, list: [1, 2] };
    expect(mergePatch(target, { nested: { drop: null, add: "x" }, list: [3] })).toEqual({
      a: 1,
      nested: { keep: true, add: "x" },
      list: [3],
    });
    expect(mergePatch(target, "replaced")).toBe("replaced");
    const patched = mergePatch(undefined, JSON.parse('{"__proto__": {"polluted": true}}') as Json);
    expect(Object.getPrototypeOf(patched)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    let deep: Json = 1;
    for (let i = 0; i <= MAX_PATCH_DEPTH + 2; i++) deep = { a: deep };
    expect(() => mergePatch(undefined, deep)).toThrow(PatchDepthError);
  });

  it("prefixes personal scopes so a Member named shared never collides with the shared scope", () => {
    expect(personalScope("shared")).not.toBe(SHARED_SCOPE);
    expect(receives({ principalId: "shared", name: "shared" }, personalScope("shared"))).toBe(true);
    expect(receives({ principalId: "other", name: "other" }, personalScope("shared"))).toBe(false);
    expect(receives({ principalId: null, name: null }, SHARED_SCOPE)).toBe(true);
    expect(receives({ principalId: null, name: null }, personalScope("shared"))).toBe(false);
  });

  it("reads If-Match versions and refuses anything else", () => {
    expect(parseIfMatch(null)).toBeNull();
    expect(parseIfMatch('"v3"')).toEqual({ kind: "version", version: 3 });
    expect(parseIfMatch('W/"v0"')).toEqual({ kind: "version", version: 0 });
    expect(parseIfMatch("*")).toEqual({ kind: "exists" });
    for (const bad of ['"3"', "v", "v01", "v-1", "v1.5", '"abc"'])
      expect(parseIfMatch(bad), bad).toBe("invalid");
  });

  it("refuses empty, long, slashed, control and reserved keys", () => {
    expect(keyProblem("notes", "shared")).toBeNull();
    expect(keyProblem("state", "me")).toBeNull();
    for (const bad of ["", "x".repeat(129), "a/b", "a\u0000b", "me", "state"])
      expect(keyProblem(bad, "shared"), bad).not.toBeNull();
  });
});

describe("Active Site hooks", () => {
  const card = { kind: "card", cardId: "t3", path: "/api/hooks/x" };
  const decode = (hooks: unknown) => activeConfigOf({ active: { hooks } });

  it("decodes hook configs, and turns any invalid one into a plain static site", () => {
    const config = decode({
      submit: { target: card, delivery: "queue", maxAttempts: 20, rateLimit: false },
      notify: {
        target: { kind: "external", urlStore: { storeId: "vault", key: "URL" }, method: "PUT" },
        envelope: "raw",
        turnstile: { secretStore: { storeId: "vault", key: "TURNSTILE" } },
      },
    });
    expect(hasActiveFeatures(config)).toBe(true);
    expect(hasActiveFeatures(decode({}))).toBe(false);
    const invalid = [
      { "Bad-Name": { target: card } },
      { x: { target: { ...card, path: "relative" } } },
      { x: { target: { ...card, method: "GET" } } },
      { x: { target: { kind: "external", url: "https://example.org" } } },
      { x: { target: card, maxAttempts: 51 } },
      { x: { target: card, maxBodyBytes: 1_048_577 } },
      { x: { target: card, rateLimit: { max: 0, windowSec: 60 } } },
      Object.fromEntries(Array.from({ length: MAX_HOOKS + 1 }, (_, i) => [`h${i}`, { target: card }])),
    ];
    for (const hooks of invalid) expect(decode(hooks), JSON.stringify(hooks).slice(0, 80)).toBeNull();
  });

  it("keeps a card path on the card's own origin", () => {
    expect(hookPathProblem("/api/hooks/x?y=1")).toBeNull();
    for (const path of ["api", "//evil.com/x", "/a/../b", "/a\\b", "/a#b", "/a b", "/a\u0000"])
      expect(hookPathProblem(path), path).not.toBeNull();
  });

  it("reads the hop count, backs off up to an hour, and rate-limits only public-use sites by default", () => {
    expect([parseHop(null), parseHop("2"), parseHop("-1"), parseHop("1.5"), parseHop("02")]).toEqual([
      0,
      2,
      "invalid",
      "invalid",
      "invalid",
    ]);
    expect([1, 2, 3].map(retryDelayMs)).toEqual([10_000, 20_000, 40_000]);
    expect(retryDelayMs(30)).toBe(RETRY_MAX_MS);
    const hook = { target: card } as HookConfig;
    expect(rateLimitOf(hook, true)).toEqual(DEFAULT_PUBLIC_RATE_LIMIT);
    expect(rateLimitOf(hook, false)).toBeNull();
    expect(rateLimitOf({ ...hook, rateLimit: false }, true)).toBeNull();
    expect(rateLimitOf({ ...hook, rateLimit: { max: 2, windowSec: 5 } }, false)).toEqual({
      max: 2,
      windowSec: 5,
    });
  });

  it("wraps the payload in the kitshn envelope, or sends it raw, and takes the Turnstile field out", () => {
    const call = {
      actor: { principalId: "id-ana", name: "Ana", kind: "identity", sets: ["crew"] },
      cardId: "board",
      hook: "submit",
      at: Date.UTC(2026, 0, 2),
      payload: { summary: "done" },
    };
    expect(hookBody(undefined, call)).toEqual({
      actor: { principalId: "id-ana", name: "Ana", kind: "identity", sets: ["crew"] },
      cardId: "board",
      hook: "submit",
      at: "2026-01-02T00:00:00.000Z",
      payload: { summary: "done" },
    });
    expect(hookBody("raw", call)).toEqual({ summary: "done" });
    expect(takeTurnstile(null, { _turnstile: "tok", a: 1 })).toEqual({ token: "tok", payload: { a: 1 } });
    expect(takeTurnstile("head", { _turnstile: "tok" })).toEqual({ token: "head", payload: {} });
    expect(takeTurnstile(null, [1])).toEqual({ token: null, payload: [1] });
  });
});

describe("ipBucket", () => {
  it("keeps an IPv4 address and folds an IPv6 address into its /64", () => {
    expect(ipBucket("203.0.113.9")).toBe("203.0.113.9");
    expect(ipBucket("::ffff:203.0.113.9")).toBe("203.0.113.9");
    const bucket = "2001:db8:1:2::/64";
    for (const ip of ["2001:db8:1:2:aaaa::1", "2001:db8:1:2:ffff:1:2:3", "2001:DB8:0001:0002::9%eth0"])
      expect(ipBucket(ip), ip).toBe(bucket);
    expect(ipBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipBucket("2001:db8:1:3::1")).not.toBe(bucket);
    expect([ipBucket(null), ipBucket("")]).toEqual(["unknown", "unknown"]);
  });
});

describe("row rules", () => {
  const ana = { level: "use", principalId: "id-ana" } as const;
  const bob = { level: "use", principalId: "id-bob" } as const;
  const owner = { level: "control", principalId: "id-owner" } as const;
  const visitor = { level: "view", principalId: null } as const;
  const outsider = { level: null, principalId: "id-ana" } as const;

  it("lets a level rule in by level, an author rule only the signed-in author, and none nobody", () => {
    const matrix = [
      ["view", [true, true, true, true, false]],
      ["use", [true, true, true, false, false]],
      ["control", [false, false, true, false, false]],
      ["author", [true, false, false, false, false]],
      ["author | control", [true, false, true, false, false]],
      ["none", [false, false, false, false, false]],
    ] as const;
    for (const [rule, expected] of matrix)
      expect(
        [ana, bob, owner, visitor, outsider].map((caller) => ruleAllows(rule, caller, "id-ana")),
        rule,
      ).toEqual(expected);
    // An anonymous visitor never matches an anonymous row, and a row not made yet has no author.
    expect(ruleAllows("author", visitor, null)).toBe(false);
    expect(ruleAllows("author", ana, undefined)).toBe(false);
  });

  it("lists all, own or no rows under a read rule", () => {
    expect(readScope("view", visitor)).toBe("all");
    expect(readScope("control", ana)).toBe("none");
    expect(readScope("author", ana)).toBe("own");
    expect(readScope("author", visitor)).toBe("none");
    expect(readScope("author | control", bob)).toBe("own");
    expect(readScope("author | control", owner)).toBe("all");
    expect(readScope("view", outsider)).toBe("none");
    expect(rulesOf({})).toEqual({
      read: "view",
      create: "use",
      update: "author | control",
      delete: "author | control",
    });
  });
});

describe("sqlProblem", () => {
  it("takes one read-only statement over the site tables", () => {
    for (const sql of [
      "SELECT id, data_json FROM rows WHERE collection = 'notes'",
      "  select count(*) from rows;  ",
      "WITH mine AS (SELECT * FROM rows WHERE created_by = :me) SELECT id FROM mine",
      "SELECT key FROM kv WHERE json_extract(value_json, '$.status') = 'delete it'",
      "SELECT * FROM rows WHERE json_extract(data_json, '$.state') = 'update'",
    ])
      expect(sqlProblem(sql), sql).toBeNull();
  });

  it("refuses writes, schema changes, admin words, several statements, comments and hidden tables", () => {
    for (const sql of [
      "",
      "DELETE FROM rows",
      "INSERT INTO rows VALUES (1)",
      "SELECT 1; DELETE FROM rows",
      "SELECT 1;;",
      "SELECT * FROM rows -- tail",
      "SELECT /* x */ 1",
      "PRAGMA table_info(rows)",
      "SELECT * FROM pragma_table_info('rows')",
      "SELECT * FROM hook_deliveries",
      "SELECT * FROM HOOK_DELIVERIES",
      "SELECT * FROM sqlite_master",
      "SELECT * FROM 'sqlite_schema'",
      "SELECT * FROM sqlite_temp_master",
      "SELECT * FROM _cf_KV",
      "WITH x AS (SELECT 1) UPDATE rows SET id = 1",
      "VALUES (1)",
      "SELECT 'unclosed",
      "ATTACH DATABASE 'x' AS y",
      "SELECT 1 FROM rows WHERE id IN (SELECT id FROM rows) AND 1 = 1 UNION SELECT 2 FROM kv WHERE drop = 1",
      "select 1".padEnd(5000, " ") + "x",
    ])
      expect(sqlProblem(sql), sql).not.toBeNull();
    // Quotes inside double-quoted, backtick, or bracket identifiers cannot hide write keywords after them.
    for (const bypass of [
      `WITH t("'") AS (SELECT 1) DELETE FROM rows WHERE id NOT IN (SELECT "'" FROM t) RETURNING id`,
      "WITH t(`'`) AS (SELECT 1) UPDATE rows SET data_json = '{}'",
      "WITH t([']) AS (SELECT 1) INSERT INTO kv VALUES ('shared','x','1',1,1,null)",
    ])
      expect(sqlProblem(bypass), bypass).not.toBeNull();
    expect(compileQuery("SELECT [:keep] AS v, :p AS p FROM rows")).toEqual({
      text: "SELECT [:keep] AS v, ? AS p FROM rows",
      names: ["p"],
    });
  });

  it("binds only :name parameters that a query declares, outside strings", () => {
    expect(compileQuery("SELECT * FROM rows WHERE created_by = :me AND id = :id AND x = ':no';")).toEqual({
      text: "SELECT * FROM rows WHERE created_by = ? AND id = ? AND x = ':no'",
      names: ["me", "id"],
    });
    for (const sql of ["SELECT ?", "SELECT ?1", "SELECT @x", "SELECT $x", "SELECT :"])
      expect("problem" in compileQuery(sql), sql).toBe(true);
    expect(queryProblem({ sql: "SELECT :tag", params: ["tag"] })).toBeNull();
    expect(queryProblem({ sql: "SELECT :tag" })).toMatch(/does not declare/);
    expect(queryProblem({ sql: "SELECT :me" })).toBeNull();
  });
});

describe("collection, query and upload configs", () => {
  const decode = (active: unknown) => Schema.decodeUnknownOption(ActiveConfigSchema)(active)._tag;

  it("turns the site active for collections, queries or enabled uploads only", () => {
    expect(hasActiveFeatures({ collections: { notes: {} } })).toBe(true);
    expect(hasActiveFeatures({ queries: { open: { sql: "SELECT 1" } } })).toBe(true);
    expect(hasActiveFeatures({ uploads: { enabled: true } })).toBe(true);
    expect(hasActiveFeatures({ uploads: { enabled: false }, collections: {} })).toBe(false);
  });

  it("refuses bad names, unsafe SQL, undeclared or reserved parameters, author creates and caps", () => {
    expect(decode({ collections: { notes: { indexes: ["itemId"], rules: { read: "author" } } } })).toBe(
      "Some",
    );
    expect(decode({ queries: { mine: { sql: "SELECT id FROM rows WHERE created_by = :me" } } })).toBe("Some");
    expect(decode({ uploads: { enabled: true, maxBytes: 10, delete: "control" } })).toBe("Some");
    for (const bad of [
      { collections: { Notes: {} } },
      { collections: { notes: { indexes: ["a.b"] } } },
      { collections: { notes: { indexes: Array.from({ length: 9 }, (_, i) => `f${i}`) } } },
      { collections: { notes: { rules: { create: "author" } } } },
      { collections: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`c${i}`, {}])) },
      { queries: { bad: { sql: "DELETE FROM rows" } } },
      { queries: { bad: { sql: "SELECT * FROM hook_deliveries" } } },
      { queries: { bad: { sql: "SELECT :x" } } },
      { queries: { bad: { sql: "SELECT :me", params: ["me"] } } },
      { uploads: { enabled: true, maxBytes: 100 * 1024 * 1024 + 1 } },
      { uploads: { enabled: true, delete: "use" } },
    ])
      expect(decode(bad), JSON.stringify(bad).slice(0, 80)).toBe("None");
  });

  it("reads sort keys, file names and media types safely", () => {
    expect(sortBy("createdAt")).toBe("createdAt");
    expect(sortBy("data.priority")).toEqual({ field: "priority" });
    for (const bad of ["data.", "data.a-b", "priority", "data.x'--"]) expect(sortBy(bad), bad).toBeNull();
    expect(safeFilename("../../etc/passwd")).toBe("passwd");
    expect(safeFilename("C:\\photos\\my cat.jpg")).toBe("my_cat.jpg");
    expect(safeFilename("..")).toBe("file");
    expect(safeFilename(null)).toBe("file");
    expect(safeContentType("Image/PNG; charset=x")).toBe("image/png");
    expect(safeContentType("text/html\r\nx: y")).toBe("application/octet-stream");
    expect(safeContentType(null)).toBe("application/octet-stream");
    expect(
      ["text/html", "image/svg+xml", "application/xml", "text/javascript", "text/xsl"].every(downloadsOnly),
    ).toBe(true);
    expect(
      ["image/png", "image/webp", "application/pdf", "text/plain", "audio/mpeg", "video/mp4"].some(
        downloadsOnly,
      ),
    ).toBe(false);
  });

  it("checks the bounds of an import", () => {
    const row = {
      collection: "notes",
      id: "a",
      data: {},
      version: 1,
      createdBy: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const kv = { scope: "shared", key: "state", value: 1, version: 1, updatedAt: 1, updatedBy: null };
    expect(importProblem({ version: 1, kv: [kv], rows: [row] })).toBeNull();
    expect(importProblem({ version: 1, rows: [row, row] })).toMatch(/twice/);
    expect(importProblem({ version: 1, rows: [{ ...row, id: "a/b" }] })).toMatch(/row id/);
    expect(importProblem({ version: 1, rows: [{ ...row, data: [] as never }] })).toMatch(/JSON object/);
    expect(importProblem({ version: 1, kv: [{ ...kv, scope: "other" }] })).toMatch(/scope/);
    expect(importProblem({ version: 1, kv: [{ ...kv, key: "me" }] })).toMatch(/reserved/);
    const many = Array.from({ length: MAX_ROWS_PER_COLLECTION + 1 }, (_, i) => ({ ...row, id: `r${i}` }));
    expect(importProblem({ version: 1, rows: many })).toMatch(/more than/);
  });
});
