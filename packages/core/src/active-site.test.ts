import type { JsonObject } from "./card.ts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  byteRange,
  byteRangeHeaders,
  machineDataProblem,
  DEFAULT_PUBLIC_RATE_LIMIT,
  MAX_HOOKS,
  MAX_PATCH_DEPTH,
  PatchDepthError,
  RETRY_MAX_MS,
  SHARED_SCOPE,
  ActiveConfigSchema,
  MAX_ROWS_PER_COLLECTION,
  MAX_VALUE_BYTES,
  activeConfigOf,
  compileQuery,
  downloadsOnly,
  hasActiveFeatures,
  importProblem,
  queryProblem,
  rowData,
  RowShapeSchema,
  readScope,
  ruleAllows,
  rulesOf,
  safeContentType,
  contentDisposition,
  safeFilename,
  shownFilename,
  uploadKey,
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
  cronProblem,
  nextCronTime,
  notifyMessage,
  opButtonInput,
  secretsEqual,
  DEFAULT_NOTIFY_RATE_LIMIT,
  type OpButtonConfig,
  MAX_VALUE_DEPTH,
  encodeValue,
  nestsDeeper,
  type SiteRow,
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

  it("takes a value of at most 100 levels, however deep the refused one is", () => {
    const nested = (levels: number, inner: Json = 1): Json => {
      let value = inner;
      for (let n = 0; n < levels; n++) value = n % 2 ? [value] : { a: value };
      return value;
    };
    expect(encodeValue(nested(MAX_VALUE_DEPTH))).toHaveProperty("json");
    const refused = { problem: "A value nests at most 100 levels.", reason: "invalid" };
    expect(encodeValue(nested(MAX_VALUE_DEPTH + 1))).toEqual(refused);
    expect(encodeValue(nested(200_000))).toEqual(refused);
    expect(encodeValue([1, nested(MAX_VALUE_DEPTH), "x"])).toEqual(refused);
    // Many values beside each other are no depth.
    expect(encodeValue(Array.from({ length: 5000 }, () => [{}]))).toHaveProperty("json");
    expect([nestsDeeper("text", 0), nestsDeeper([], 0), nestsDeeper({}, 1)]).toEqual([false, true, false]);
    expect(rowData({ m: nested(MAX_VALUE_DEPTH) })).toEqual(refused);
    const row = { collection: "notes", id: "one", version: 1, createdBy: null, createdAt: 1, updatedAt: 1 };
    const data = { m: nested(MAX_VALUE_DEPTH) } as SiteRow["data"];
    expect(importProblem({ version: 1, rows: [{ ...row, data }] })).toBe(`row notes/one: ${refused.problem}`);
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
  const decode = (hooks: unknown) =>
    activeConfigOf({
      capabilities: { data: { version: 1, config: { hooks } as JsonObject, grantedBy: null } },
    });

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

describe("declared row shapes", () => {
  const shape = {
    fields: {
      title: { type: "string" },
      score: { type: "number", nullable: true },
      done: { type: "boolean", optional: true },
    },
  } as const;
  it("distinguishes absence from null and does not coerce values", () => {
    expect(rowData({ title: "a", score: null }, shape)).toHaveProperty("data");
    expect(rowData({ title: "a", score: 0, done: false }, shape)).toHaveProperty("data");
    for (const score of [false, "0", Infinity, [], {}])
      expect(rowData({ title: "a", score }, shape)).toMatchObject({
        reason: "invalid",
        problem: expect.stringContaining("data.score"),
      });
    expect(rowData({ title: "a" }, shape)).toMatchObject({ problem: "data.score is required." });
    expect(rowData({ title: "a", score: 1, done: null }, shape)).toHaveProperty("problem");
  });
  it("keeps undeclared collections open and does not report unknown user keys", () => {
    const row = { title: "a", score: 1, privatekey: "privatevalue" };
    expect(rowData(row)).toHaveProperty("data");
    expect(rowData(row, { ...shape, allowExtra: true })).toHaveProperty("data");
    expect(rowData(row, shape)).toMatchObject({ problem: "data contains an undeclared field." });
    expect(rowData({}, { fields: { constructor: { type: "string" as const } } })).toHaveProperty("problem");
    expect(Schema.is(RowShapeSchema)({ fields: { "a-b": { type: "number" } } })).toBe(false);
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
      "SELECT * FROM 'SITE_OUTBOX'",
      'SELECT * FROM "SITE_USAGE"',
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

  it("enables visitor choices independently of named presence", () => {
    expect(decode({ live: true, visitorChoices: true })).toBe("Some");
    expect(decode({ visitorChoices: false })).toBe("Some");
    expect(hasActiveFeatures({ visitorChoices: true })).toBe(true);
    expect(decode({ live: false, visitorChoices: true })).toBe("Some");
    expect(decode({ live: true, visitorChoices: 1 })).toBe("None");
  });

  it("turns the site active for collections, queries or enabled uploads only", () => {
    expect(hasActiveFeatures({ collections: { notes: {} } })).toBe(true);
    expect(hasActiveFeatures({ queries: { open: { sql: "SELECT 1" } } })).toBe(true);
    expect(hasActiveFeatures({ uploads: { enabled: true } })).toBe(true);
    expect(hasActiveFeatures({ uploads: { enabled: false }, collections: {} })).toBe(false);
  });

  it("limits compound indexes across collections and requires distinct bounded filter fields", () => {
    const index = { where: ["status", "priority"], sort: "createdAt" };
    const notes = { compoundIndexes: [index] };
    expect(decode({ collections: { notes } })).toBe("Some");
    for (const where of [[], ["a.b"], ["a", "a"], ["a", "b", "c", "d"]])
      expect(decode({ collections: { notes: { compoundIndexes: [{ ...index, where }] } } })).toBe("None");
    expect(decode({ collections: { notes, other: { compoundIndexes: Array(4).fill(index) } } })).toBe("None");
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
      { collections: { notes: { createRateLimit: { max: 0, windowSec: 60 } } } },
      { collections: { notes: { createRateLimit: { max: 1, windowSec: 86_401 } } } },
      { collections: { notes: { maxCreateBodyBytes: 0 } } },
      { collections: { notes: { maxCreateBodyBytes: MAX_VALUE_BYTES + 1 } } },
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

  it("keeps the letters, spaces and emoji of a file name, and nothing that can break a page or a header", () => {
    for (const name of [
      "תמונה 1.jpg",
      "Café.jpg",
      "صورة.png",
      "Фото (2).mov",
      "写真、東京.heic",
      "👩‍👩‍👧 क्षत्रिय.jpg",
      "a+b%20#1;x,y.txt",
      "file",
    ])
      expect(shownFilename(name)).toBe(name);
    for (const [name, shown] of [
      ["../../etc/passwd", "passwd"],
      ["C:\\photos\\my cat.jpg", "my cat.jpg"],
      [`"a'b\`<c>&d=.jpg`, "abcd.jpg"],
      ["a\0b\r\nc\u0085d\u2028e\x7f.jpg", "abcde.jpg"],
      ["photo\u202egpj.exe", "photogpj.exe"],
      ["\u2066\u200f.htaccess", "htaccess"],
      [" . ..env ", "env"],
      ["half \ud83d.jpg", "half .jpg"],
      ["..", "file"],
      ["", "file"],
      [null, "file"],
    ] as const) {
      expect(shownFilename(name), String(name)).toBe(shown);
      expect(shownFilename(shown)).toBe(shown);
    }
  });

  it("cuts a long file name between two letters, and before its extension", () => {
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    for (const [letter, size] of [
      ["a", 1],
      ["ת", 2],
      ["写", 3],
      ["e\u0301", 3],
      ["👩‍👩‍👧", 18],
    ] as const) {
      const name = shownFilename(letter.repeat(300) + ".jpeg");
      expect(name).toBe(letter.repeat(Math.floor(195 / size)) + ".jpeg");
      expect(bytes(name)).toBeLessThanOrEqual(200);
      expect(shownFilename(name)).toBe(name);
    }
    expect(shownFilename("a." + "b".repeat(300))).toBe("a." + "b".repeat(198));
    expect(shownFilename("a" + "\u0301".repeat(300) + ".jpg")).toBe("file.jpg");
    expect(shownFilename("x".repeat(195) + "  y.jpg")).toBe("x".repeat(195) + ".jpg");
  });

  it("names a download in ASCII for old clients and in its own letters for the others", () => {
    expect(contentDisposition("inline", "תמונה 1.jpg")).toBe(
      `inline; filename="______1.jpg"; filename*=UTF-8''%D7%AA%D7%9E%D7%95%D7%A0%D7%94%201.jpg`,
    );
    const odd = contentDisposition("attachment", `a'(*)!;"\r\nx.txt`);
    expect(odd).toBe(
      `attachment; filename="a_________x.txt"; filename*=UTF-8''a%27%28%2A%29%21%3B%22%0D%0Ax.txt`,
    );
    expect(() => new Headers({ "content-disposition": odd })).not.toThrow();
    // The key in R2 and the path on a machine.
    expect(uploadKey("site", "id", "תמונה 1.jpg")).toBe("files/site/_uploads/id/______1.jpg");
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

  it("reads one byte range of a Range header, and falls back to the whole file", () => {
    const of = (range: string | null, size = 10, ifRange?: string) =>
      byteRange(
        new Headers({
          ...(range === null ? {} : { range }),
          ...(ifRange === undefined ? {} : { "if-range": ifRange }),
        }),
        size,
      );
    expect(of("bytes=0-1")).toEqual({ status: 206, offset: 0, length: 2 });
    expect(of("bytes=4-")).toEqual({ status: 206, offset: 4, length: 6 });
    expect(of("bytes=-3")).toEqual({ status: 206, offset: 7, length: 3 });
    expect(of("bytes=-30")).toEqual({ status: 206, offset: 0, length: 10 });
    expect(of("bytes=8-99")).toEqual({ status: 206, offset: 8, length: 2 });
    expect(of("Bytes = 9-9")).toEqual({ status: 206, offset: 9, length: 1 });
    for (const unsatisfiable of ["bytes=10-", "bytes=10-12", "bytes=5-4", "bytes=-0"])
      expect(of(unsatisfiable), unsatisfiable).toEqual({ status: 416 });
    for (const whole of [
      null,
      "bytes=0-1,4-5",
      "items=0-1",
      "bytes=a-1",
      "bytes=1e1-",
      "bytes=0x1-",
      "bytes=1-2-3",
      "bytes=",
    ])
      expect(of(whole), String(whole)).toEqual({ status: 200 });
    expect(of("bytes=0-1", 10, '"etag"')).toEqual({ status: 200 });
    // An empty file is whole for any range, as restic.ts answers it.
    expect(of("bytes=0-", 0)).toEqual({ status: 200 });
    expect(of("bytes=-1", 0)).toEqual({ status: 200 });
    expect(byteRangeHeaders({ status: 206, offset: 7, length: 3 }, 10)).toEqual({
      "accept-ranges": "bytes",
      "content-length": "3",
      "content-range": "bytes 7-9/10",
    });
    expect(byteRangeHeaders({ status: 416 }, 10)).toMatchObject({ "content-range": "bytes */10" });
    expect(byteRangeHeaders({ status: 200 }, 10)).toEqual({
      "accept-ranges": "bytes",
      "content-length": "10",
    });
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

describe("crons", () => {
  const at = (text: string) => Date.parse(`${text}Z`);
  const next = (schedule: string, after: string) => {
    const time = nextCronTime(schedule, at(after));
    return time === null ? null : new Date(time).toISOString().slice(0, 16);
  };

  it("finds the next minute strictly after a time, in UTC", () => {
    expect(next("* * * * *", "2026-03-01T10:00:00")).toBe("2026-03-01T10:01");
    expect(next("* * * * *", "2026-03-01T10:00:59")).toBe("2026-03-01T10:01");
    expect(next("*/15 * * * *", "2026-03-01T10:14:00")).toBe("2026-03-01T10:15");
    expect(next("*/15 * * * *", "2026-03-01T10:45:00")).toBe("2026-03-01T11:00");
    expect(next("0 9 * * *", "2026-03-01T09:00:00")).toBe("2026-03-02T09:00");
    expect(next("30 2,14 * * *", "2026-03-01T03:00:00")).toBe("2026-03-01T14:30");
    expect(next("0 8-17/3 * * *", "2026-03-01T12:00:00")).toBe("2026-03-01T14:00");
    expect(next("59 23 31 12 *", "2026-12-31T23:59:00")).toBe("2027-12-31T23:59");
  });

  it("follows months, the 31st, leap years and days of the week", () => {
    expect(next("0 0 31 * *", "2026-04-01T00:00:00")).toBe("2026-05-31T00:00");
    expect(next("0 0 29 2 *", "2026-01-01T00:00:00")).toBe("2028-02-29T00:00");
    expect(next("0 0 1 */6 *", "2026-02-01T00:00:00")).toBe("2026-07-01T00:00");
    // 2026-03-01 is a Sunday; 0 and 7 both mean Sunday.
    expect(next("0 12 * * 0", "2026-03-01T13:00:00")).toBe("2026-03-08T12:00");
    expect(next("0 12 * * 7", "2026-03-01T11:00:00")).toBe("2026-03-01T12:00");
    expect(next("0 9 * * 1-5", "2026-03-06T10:00:00")).toBe("2026-03-09T09:00");
    // Both day fields restricted: either matches (the 15th, or a Monday).
    expect(next("0 0 15 * 1", "2026-03-10T00:00:00")).toBe("2026-03-15T00:00");
    expect(next("0 0 15 * 1", "2026-03-15T00:00:00")).toBe("2026-03-16T00:00");
    // A day field that starts with * matches every day, so only the other one counts.
    expect(next("0 0 */10 * 1", "2026-03-02T00:00:00")).toBe("2026-03-09T00:00");
  });

  it("refuses bad fields, ranges and schedules that never run", () => {
    expect(cronProblem("0 0 * * *")).toBeNull();
    expect(cronProblem(" 5,10 1-3/2 1 1-12 0-7 ")).toBeNull();
    for (const bad of [
      "",
      "* * * *",
      "* * * * * *",
      "60 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * 32 * *",
      "* * * 13 *",
      "* * * * 8",
      "5-1 * * * *",
      "*/0 * * * *",
      "1/5 * * * *",
      "1-2-3 * * * *",
      "a * * * *",
      "-1 * * * *",
      "1,,2 * * * *",
      "0 0 * JAN *",
      "0 0 30 2 *",
      "0 0 31 4,6,9,11 *",
    ])
      expect(cronProblem(bad), bad).not.toBeNull();
    expect(nextCronTime("0 0 30 2 *", 0)).toBeNull();
  });
});

describe("op buttons, inbound webhooks, notify and crons", () => {
  const decode = (active: unknown) => Schema.decodeUnknownOption(ActiveConfigSchema)(active)._tag;
  const button = (more: Record<string, unknown> = {}) => ({ cardId: "app", op: "compose.restart", ...more });

  it("turns the site active for each of them", () => {
    expect(hasActiveFeatures({ ops: { restart: button() as OpButtonConfig } })).toBe(true);
    expect(
      hasActiveFeatures({ inbound: { gh: { auth: "wire", target: { kind: "kv", key: "last" } } } }),
    ).toBe(true);
    expect(hasActiveFeatures({ notify: { enabled: true, recipients: [] } })).toBe(true);
    expect(hasActiveFeatures({ notify: { enabled: false, recipients: [] } })).toBe(false);
    expect(hasActiveFeatures({ crons: { daily: { schedule: "0 0 * * *", hook: "h" } } })).toBe(true);
  });

  it("accepts valid configs and refuses a browser override of the card or a fixed key", () => {
    expect(
      decode({
        ops: {
          restart: button({ fixedInput: { service: "web" }, allowInputKeys: ["reason"], level: "control" }),
        },
        inbound: {
          gh: {
            auth: { secretStore: { storeId: "vault", key: "GH_SECRET" } },
            target: { kind: "collection", collection: "events" },
          },
          last: {
            auth: "wire",
            target: { kind: "kv", key: "last", mode: "patch" },
            rateLimit: { max: 5, windowSec: 60 },
          },
        },
        notify: { enabled: true, recipients: ["owner"], level: "control", rateLimit: false },
        crons: { nightly: { schedule: "0 3 * * *", hook: "backup", payload: { full: true } } },
      }),
    ).toBe("Some");
    for (const bad of [
      { ops: { restart: button({ fixedInput: { cardId: "other" } }) } },
      { ops: { restart: button({ allowInputKeys: ["cardId"] }) } },
      { ops: { restart: button({ allowInputKeys: ["__proto__"] }) } },
      { ops: { restart: button({ allowInputKeys: ["constructor"] }) } },
      { ops: { restart: button({ op: "wire.set" }) } },
      { ops: { restart: button({ op: "site.configure" }) } },
      { ops: { restart: button({ op: "card.delete" }) } },
      { ops: { restart: button({ op: "member.create" }) } },
      { ops: { restart: button({ fixedInput: { service: "web" }, allowInputKeys: ["service"] }) } },
      { ops: { restart: button({ op: "" }) } },
      { ops: { restart: button({ op: "restart" }) } },
      { ops: { restart: button({ op: "Compose.Restart" }) } },
      { ops: { restart: button({ allowInputKeys: ["a.b"] }) } },
      { ops: { restart: button({ level: "view" }) } },
      { ops: { Restart: button() } },
      { ops: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`b${i}`, button()])) },
      { inbound: { gh: { auth: "token", target: { kind: "kv", key: "x" } } } },
      { inbound: { gh: { auth: "wire", target: { kind: "kv", key: "state" } } } },
      { inbound: { gh: { auth: "wire", target: { kind: "kv", key: "a/b" } } } },
      { inbound: { gh: { auth: "wire", target: { kind: "collection", collection: "Bad" } } } },
      {
        inbound: {
          gh: {
            auth: { secretStore: { storeId: "vault", key: "bad-key" } },
            target: { kind: "kv", key: "x" },
          },
        },
      },
      {
        inbound: Object.fromEntries(
          Array.from({ length: 17 }, (_, i) => [`i${i}`, { auth: "wire", target: { kind: "kv", key: "x" } }]),
        ),
      },
      { notify: { enabled: true, recipients: Array.from({ length: 21 }, (_, i) => `m${i}`) } },
      { crons: { nightly: { schedule: "0 3 * *", hook: "backup" } } },
      { crons: { nightly: { schedule: "0 0 30 2 *", hook: "backup" } } },
      { crons: { nightly: { schedule: "0 3 * * *", hook: "Bad Hook" } } },
      {
        crons: Object.fromEntries(
          Array.from({ length: 17 }, (_, i) => [`c${i}`, { schedule: "* * * * *", hook: "h" }]),
        ),
      },
    ])
      expect(decode(bad), JSON.stringify(bad).slice(0, 100)).toBe("None");
  });

  it("builds op input from allowed keys only, and never lets the browser change fixed keys or the card", () => {
    const config = button({ fixedInput: { service: "web" }, allowInputKeys: ["reason"] }) as OpButtonConfig;
    const input = opButtonInput(
      config,
      JSON.parse('{"reason":"slow","service":"db","cardId":"other","extra":1,"__proto__":{"x":1}}') as Record<
        string,
        Json
      >,
    );
    expect(input).toEqual({ reason: "slow", service: "web", cardId: "app" });
    expect(Object.getPrototypeOf(input)).toBe(Object.prototype);
  });

  it("reads a notification: a title, an optional body and a path of the site only", () => {
    expect(notifyMessage({ title: "Build done" })).toEqual({ title: "Build done", body: "", path: "/" });
    expect(notifyMessage({ title: "Hi", body: "b", path: "/runs/4?x=1#top" })).toEqual({
      title: "Hi",
      body: "b",
      path: "/runs/4?x=1#top",
    });
    for (const bad of [
      null,
      "text",
      {},
      { title: "" },
      { title: " " },
      { title: "x".repeat(121) },
      { title: "x", body: "x".repeat(301) },
      { title: "x", path: "https://evil.example/" },
      { title: "x", path: "//evil.example/" },
      { title: "x", path: "/\\evil.example" },
      { title: "x", path: "relative" },
      { title: "x", path: "/a b" },
      { title: "x", path: 5 },
      { title: "x", recipients: ["someone"] },
    ] as Json[])
      expect("problem" in notifyMessage(bad), JSON.stringify(bad)).toBe(true);
  });

  it("defaults the notify rate limit only where everyone uses the site", () => {
    expect(rateLimitOf({}, true, DEFAULT_NOTIFY_RATE_LIMIT)).toEqual(DEFAULT_NOTIFY_RATE_LIMIT);
    expect(rateLimitOf({}, false, DEFAULT_NOTIFY_RATE_LIMIT)).toBeNull();
    expect(rateLimitOf({ rateLimit: false }, true, DEFAULT_NOTIFY_RATE_LIMIT)).toBeNull();
    expect(rateLimitOf({ rateLimit: { max: 2, windowSec: 9 } }, false)).toEqual({ max: 2, windowSec: 9 });
  });

  it("compares secrets by value and never accepts an empty one", async () => {
    expect(await secretsEqual("s3cret", "s3cret")).toBe(true);
    expect(await secretsEqual("s3cret", "s3creT")).toBe(false);
    expect(await secretsEqual("s3cre", "s3cret")).toBe(false);
    expect(await secretsEqual("", "")).toBe(false);
  });
});

describe("machineDataProblem", () => {
  it("refuses any WITH query on a machine site, and takes the rest", () => {
    expect(machineDataProblem({ kv: true, queries: { open: { sql: "SELECT * FROM rows" } } })).toBeNull();
    expect(machineDataProblem({ crons: {}, hooks: {}, ops: {}, inbound: {} })).toBeNull();
    const loop = "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT x FROM n";
    expect(machineDataProblem({ queries: { loop: { sql: loop } } })).toContain("uses WITH");
    // SQLite allows recursive CTEs without the RECURSIVE keyword too.
    const implicitLoop = "WITH n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n";
    expect(machineDataProblem({ queries: { loop: { sql: implicitLoop } } })).toContain("uses WITH");
    // The word inside a string is no keyword.
    expect(machineDataProblem({ queries: { q: { sql: "SELECT 'with' AS word" } } })).toBeNull();
  });
});
