import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { FIRST_TILES, screenTiles, type CardId } from "@kitshn/core";
import { describe, expect, it } from "vitest";
import { fateOfKind, fateOfMeta, isCopied, LEFT_TABLES, TABLE_FATES } from "../src/v3/db/moves.ts";
import { IDENTITY_SCHEMA_VERSION, migrateV3, V3_BASE_SCHEMA_VERSION } from "../src/v3/db/schema.ts";
import * as store from "../src/v3/db/store.ts";
import { identityEnabled } from "../src/v3/db/store.ts";
import {
  COPY_FORM,
  COPY_MAX_BYTES,
  captureCopy,
  openCopy,
  sealCopy,
  sealFits,
  type Copy,
} from "../src/v3/kernel/copy.ts";
import { signedOutAt } from "../src/v3/kernel/content.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { identitySwitchedOn } from "../src/v3/kernel/identity-on.ts";
import { block, blockedVisitors, isBlocked } from "../src/v3/kernel/visitors.ts";
import { open, storeKey } from "../src/v3/plugins/stores.ts";
import { COPIED_AT, copiedRows, copyOf, joined, ORIGIN, RECOVERY_KEY, returnInto, rowsOf } from "./copy.ts";
import { fillInstallation, LEAK, OLD, rights, SECRET, tablesOf } from "./installation.ts";
import type { V3Db } from "./v3-db-worker.ts";

/** A copy of the whole installation (kernel/copy.ts), in real SQLite Durable Objects. */

const namespace = (env as unknown as { V3_DB: DurableObjectNamespace<V3Db> }).V3_DB;
const inEmpty = <R>(body: (storage: DurableObjectStorage) => R | Promise<R>) =>
  runInDurableObject(namespace.getByName(crypto.randomUUID()), (_, { storage }) => body(storage));
const filled = <R>(identity: boolean, body: (storage: DurableObjectStorage) => R | Promise<R>) =>
  inEmpty(async (storage) => {
    await fillInstallation(storage, identity);
    return body(storage);
  });

const textOf = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
/** The document with every blob in plain text behind it, so that a search sees all of it. */
const readable = (bytes: Uint8Array) =>
  textOf(bytes) +
  [...textOf(bytes).matchAll(/\{"base64":"([^"]*)"\}/g)].map(([, blob]) => atob(blob!)).join("\n");
/** Changes a document as its owner could, with a seal that fits. */
async function changed(bytes: Uint8Array, change: (copy: Record<string, unknown> & Copy) => object) {
  const { seal: _, at, ...rest } = JSON.parse(textOf(bytes)) as Record<string, unknown> & Copy;
  const content = JSON.stringify(change({ ...rest, at } as never)).slice(0, -1);
  return joined(
    await sealCopy({ chunks: [new TextEncoder().encode(content)] }, RECOVERY_KEY, Date.parse(at)),
  );
}
const dump = (sql: SqlStorage) =>
  tablesOf(sql)
    .flatMap((table) => sql.exec(`SELECT * FROM "${table}"`).toArray())
    .map((row) =>
      Object.values(row)
        .map((value) => (value instanceof ArrayBuffer ? new TextDecoder().decode(value) : String(value)))
        .join(" "),
    )
    .join("\n");

describe.each([
  ["without combined approvals", false],
  ["with combined approvals", true],
])("a copy of an installation %s", (_name, identity) => {
  it("brings back what everybody may do, and nobody gains anything", async () => {
    const before = await filled(identity, async ({ sql }) => ({
      copy: await copyOf(sql),
      rights: rights(sql),
      rows: copiedRows(sql),
    }));
    expect(Object.keys(before.rights).length).toBeGreaterThan(200);
    await inEmpty(async (storage) => {
      const { sql } = storage;
      await returnInto(storage, before.copy);
      expect(rights(sql)).toEqual(before.rights);
      const rows = copiedRows(sql);
      // kitshn counts these up or draws them anew, on purpose.
      const own = ({ meta, trust_settings, ...rest }: typeof rows) => ({
        ...rest,
        meta: meta.filter(
          ({ key }) => key !== "signed_out_at" && !(key as string).startsWith("machine-policy:"),
        ),
        trust: trust_settings?.map(({ default_age_ms, providers }) => ({ default_age_ms, providers })),
      });
      expect(own(rows)).toEqual(own(before.rows));
      expect(identitySwitchedOn(sql)).toBe(true);
    });
  });

  it("brings the same rights back in another account, and nothing that belonged to the old one", async () => {
    const before = await filled(identity, async ({ sql }) => ({
      copy: await copyOf(sql),
      rights: rights(sql),
    }));
    await inEmpty(async (storage) => {
      const { sql } = storage;
      await returnInto(storage, before.copy, "account-two");
      expect(rights(sql)).toEqual(before.rights);
      // The id with which a device signed in stays as the name of its Member. No other account knows it.
      expect(dump(sql).replaceAll(`phone-${OLD}`, "")).not.toContain(OLD);
      const box = store.getCapability(sql, "box", "place")!.config["machine"];
      expect(box).toEqual({
        joinedBy: "ana",
        joinedPasskey: true,
        key: { kind: "waiting", since: COPIED_AT },
      });
      // The files of a page on the edge stayed there. A machine still has its own.
      expect(sql.exec("SELECT card_id, revision FROM site_heads ORDER BY card_id").toArray()).toEqual([
        { card_id: "page", revision: "" },
        { card_id: "site", revision: "r-site" },
      ]);
      // No route of the old account can confirm its version any more.
      expect(sql.exec("SELECT revision, state FROM site_releases").toArray()).toEqual([
        { revision: "r-site", state: "confirmed" },
      ]);
    });
  });

  it("brings the view of a card back, with its Member and its shares", async () => {
    const copy = await filled(identity, ({ sql }) => {
      const view = { name: "Machines", needs: [] };
      sql.exec(
        "INSERT INTO card_capabilities(card_id,capability,config) VALUES ('site','view',?)",
        JSON.stringify(view),
      );
      store.putMember(sql, {
        id: "v",
        kind: "leaf",
        verifier: "view",
        externalId: "card:site",
        body: { name: "View: Machines" },
      });
      sql.exec("INSERT INTO wires(id,target_kind,target_id,who,level) VALUES ('v','card','site','v','view')");
      return copyOf(sql);
    });
    await inEmpty(async (storage) => {
      await returnInto(storage, copy);
      const { cards, members, wires } = loadGraph(storage.sql);
      expect(cards.get("site")?.capabilities.view?.config).toMatchObject({ name: "Machines" });
      expect(members.get("v")).toMatchObject({ verifier: "view", externalId: "card:site" });
      expect(wires.get("v")).toMatchObject({ who: "v", targetId: "site" });
    });
  });

  it("holds no key, no session, no code and no readable secret", async () => {
    const copy = await filled(identity, ({ sql }) => copyOf(sql));
    const all = readable(copy);
    expect(all).not.toContain(LEAK);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(RECOVERY_KEY);
    expect(all).not.toMatch(/app-connection|ci-token|w-connection|w-token|w-asks-connection|of-connection/);
    // The search sees what is there.
    expect(all).toContain("kept-deploy-recipe");
  });
});

it("leaves out the file lists of the releases, and the return still knows each release", async () => {
  const copy = await filled(true, async ({ sql }) => {
    sql.exec("UPDATE site_releases SET files = ?", JSON.stringify([{ path: "a-long-list.html" }]));
    return copyOf(sql);
  });
  expect(textOf(copy)).not.toContain("a-long-list");
  await inEmpty(async (storage) => {
    await returnInto(storage, copy);
    expect(
      storage.sql.exec("SELECT revision, files FROM site_releases ORDER BY revision").toArray(),
    ).toContainEqual({
      revision: "r-site",
      files: null,
    });
  });
});

it("says for each table and each entry of a full installation whether it moves", () =>
  filled(true, ({ sql }) => {
    expect(tablesOf(sql).filter((name) => !Object.hasOwn(TABLE_FATES, name))).toEqual([]);
    const known = (name: string) => tablesOf(sql).includes(name);
    expect(Object.keys(TABLE_FATES).filter((name) => !known(name))).toEqual([]);
    const keys = sql.exec<{ key: string }>("SELECT key FROM meta").toArray();
    expect(keys.filter(({ key }) => fateOfMeta(key) === null)).toEqual([]);
    const kinds = sql.exec<{ plugin_kind: string }>("SELECT DISTINCT plugin_kind FROM plugin_kv").toArray();
    expect(kinds.filter(({ plugin_kind }) => fateOfKind(plugin_kind) === null)).toEqual([]);
    expect(captureCopy(sql, ORIGIN).unknown).toEqual([]);
    const rows = copiedRows(sql);
    expect(Object.keys(rows).sort()).toEqual(
      Object.entries(TABLE_FATES)
        .flatMap(([name, fate]) => (fate === "by kind" || isCopied(fate) ? [name] : []))
        .sort(),
    );
  }));

it("names an entry that it does not know, instead of leaving it out in silence", () =>
  filled(false, ({ sql }) => {
    sql.exec("INSERT INTO meta VALUES ('of-an-older-kitshn', 'x')");
    sql.exec("INSERT INTO plugin_kv VALUES ('old-kind', 'shop', x'00'), ('z-kind', 'shop', x'00')");
    const { unknown } = captureCopy(sql, ORIGIN);
    expect(unknown).toEqual(["plugin_kv old-kind", "plugin_kv z-kind", "meta of-an-older-kitshn"]);
  }));

it("never copies what lets somebody in or signs for kitshn, whatever else changes in the lists", () => {
  for (const table of [
    "secrets",
    "passes",
    "asks",
    "oauth_connections",
    "auth_sessions",
    "verification_keys",
  ] as const)
    expect(TABLE_FATES[table], table).toBe("never");
  for (const key of ["push_vapid_jwk", "ask_binding_seed", "site-hook-client:app"])
    expect(fateOfMeta(key), key).toBe("never");
  // Of kitshn 2, in each kitshn that was updated from it. An unknown one would tell its owner to update.
  for (const key of ["schema_version", "v3_imported_from_v2", "paused", "tunnel-restart:box"])
    expect(fateOfMeta(key), key).toBe("never");
  for (const kind of ["join", "device-invites", "push", "address-takeover"])
    expect(fateOfKind(kind), kind).toBe("never");
});

it("keeps each blocked visitor out after a return, because the key of their IDs comes along", async () => {
  const visitor = `visitor-${"a".repeat(40)}`;
  const copy = await filled(false, ({ sql }) => {
    store.putMeta(sql, "site_visitor_key", "the-key-of-the-ids");
    block(sql, "shop" as CardId, visitor, 7);
    return copyOf(sql);
  });
  await inEmpty(async (storage) => {
    await returnInto(storage, copy);
    expect(store.getMeta(storage.sql, "site_visitor_key")).toBe("the-key-of-the-ids");
    expect(isBlocked(storage.sql, "shop" as CardId, visitor)).toBe(true);
    expect(blockedVisitors(storage.sql, "shop" as CardId)).toEqual([{ id: visitor, at: 7 }]);
  });
});

it("opens the secrets with the recovery key, and with no other", async () => {
  const copy = await filled(false, ({ sql }) => copyOf(sql));
  await inEmpty(async (storage) => {
    await returnInto(storage, copy);
    const { value } = store.getValue(storage.sql, "vault", "TOKEN")!;
    expect(await open(await storeKey(RECOVERY_KEY), "vault", "TOKEN", value)).toBe(SECRET);
    const other = await storeKey("another-key-with-at-least-32-characters");
    await expect(open(other, "vault", "TOKEN", value)).rejects.toThrow();
  });
});

it("makes again what a copy leaves out", async () => {
  const copy = await filled(true, ({ sql }) => copyOf(sql));
  await inEmpty(async (storage) => {
    const { sql } = storage;
    await returnInto(storage, copy);
    // Each reconciler applies its part once more.
    expect(
      store.pendingCapabilitySync(sql).map(({ cardId, capability }) => `${cardId} ${capability}`),
    ).toEqual(expect.arrayContaining(["box place", "page workload", "shop actions", "shop workload"]));
    expect(sql.exec("SELECT card_id, action_name FROM action_schedules").toArray()).toEqual([
      { card_id: "shop", action_name: "hook" },
      { card_id: "shop", action_name: "nightly" },
    ]);
    expect(sql.exec("SELECT member FROM member_generations ORDER BY member").toArray()).toEqual(
      ["ana", "bob", "eve", "guest"].map((member) => ({ member })),
    );
    expect(store.getMeta(sql, "pages_dirty")).toBe("1");
    // A login can have ended after the copy, and nothing in the copy says so.
    expect(signedOutAt(sql)).toBe(COPIED_AT);
    // The additions of the schema ran again after the rows.
    expect(
      sql.exec("SELECT scope_key FROM plugin_kv WHERE plugin_kind = 'site-prune'").toArray(),
    ).toHaveLength(2);
    // A daemon takes only rules with a higher number than its last ones, and it may have had many since the copy. The
    // copy has no number of the second machine.
    for (const id of ["box", "nas"] as const)
      expect(Number(store.getMeta(sql, `machine-policy:${id}`)), id).toBe(COPIED_AT * 1000);
    // Later edits find every trigger in place.
    store.putMember(sql, {
      id: "new",
      kind: "leaf",
      verifier: "person",
      externalId: "new@example.com",
      body: {},
    });
    expect(store.membersOf(sql, "all:people")).toContain("new");
    expect(() => sql.exec("DELETE FROM cards WHERE id = 'place-edge'")).toThrow("stays");
    expect(migrateV3(storage)).toBe(IDENTITY_SCHEMA_VERSION);
  });
});

it("gives each machine a higher number at each return, whatever the machines had in between", async () => {
  const copy = await filled(false, ({ sql }) => copyOf(sql));
  const numberAfter = (now: number) =>
    inEmpty(async (storage) => {
      await returnInto(storage, copy, ORIGIN.account, now);
      return Number(store.getMeta(storage.sql, "machine-policy:box"));
    });
  const first = await numberAfter(COPIED_AT);
  // A machine that connected a thousand times within an hour got a million more each time.
  expect(await numberAfter(COPIED_AT + 3_600_000)).toBeGreaterThan(first + 1_000 * 1_000_000);
  expect(await numberAfter(Date.UTC(2200, 0))).toBeLessThan(Number.MAX_SAFE_INTEGER);
});

it("comes back only into an empty database, whole or not at all", async () => {
  const copy = await filled(false, ({ sql }) => copyOf(sql));
  await inEmpty(async (storage) => {
    migrateV3(storage);
    await expect(returnInto(storage, copy)).rejects.toThrow("only into an empty kitshn");
  });
  const broken = await changed(copy, (doc) => ({
    ...doc,
    tables: { ...doc.tables, wires: { ...doc.tables["wires"]!, rows: [["w"]] } },
  }));
  await inEmpty(async (storage) => {
    await expect(returnInto(storage, broken)).rejects.toThrow();
    expect(tablesOf(storage.sql)).toEqual([]);
    await returnInto(storage, copy);
    expect(loadGraph(storage.sql).cards.has("shop")).toBe(true);
  });
});

it("refuses a copy with one changed byte, also in a field that nobody knows", async () => {
  const copy = await changed(await filled(false, ({ sql }) => copyOf(sql)), (doc) => ({
    ...doc,
    future: "x".repeat(40),
  }));
  expect((await openCopy(copy, RECOVERY_KEY)).schema).toBe(IDENTITY_SCHEMA_VERSION);
  const future = textOf(copy).indexOf('"future"');
  expect(future).toBeGreaterThan(0);
  const places = new Set([
    ...Array.from({ length: 48 }, (_, i) => future + i),
    ...Array.from({ length: 110 }, (_, i) => copy.length - 1 - i),
    ...Array.from({ length: 60 }, (_, i) => Math.floor((i * copy.length) / 60)),
  ]);
  for (const place of places) {
    const edited = copy.slice();
    edited[place]! ^= 1;
    expect(await sealFits(edited, RECOVERY_KEY), `byte ${place}`).toBe(false);
  }
  for (const other of [copy.slice(0, -1), joined([copy, new TextEncoder().encode(" ")]), new Uint8Array()])
    expect(await sealFits(other, RECOVERY_KEY)).toBe(false);
  expect(await sealFits(copy, "another-key-with-at-least-32-characters")).toBe(false);
  const edited = copy.slice();
  edited[future]! ^= 1;
  await expect(openCopy(edited, RECOVERY_KEY)).rejects.toThrow("The seal of this copy does not fit");
});

it("refuses a copy of a newer kitshn in clear words", async () => {
  const copy = await filled(false, ({ sql }) => copyOf(sql));
  const newer = "This copy comes from a newer kitshn. Update this kitshn first, then bring the copy back.";
  const rows = (doc: Copy, table: string, change: object) => ({
    ...doc,
    tables: { ...doc.tables, [table]: { ...doc.tables[table], ...change } },
  });
  for (const change of [
    (doc: Copy) => ({ ...doc, form: COPY_FORM + 1 }),
    (doc: Copy) => ({ ...doc, schema: IDENTITY_SCHEMA_VERSION + 1 }),
    (doc: Copy) => rows(doc, "robots", { columns: ["id"], rows: [["r2"]] }),
    (doc: Copy) =>
      rows(doc, "rooms", {
        columns: ["id", "parent_room_id", "name", "color"],
        rows: [["a", null, "a", "red"]],
      }),
    (doc: Copy) => rows(doc, "meta", { rows: [["future_setting", "1"]] }),
    (doc: Copy) => rows(doc, "plugin_kv", { rows: [["future-kind", "a", { base64: "" }]] }),
    // Nobody can put a login into a copy either, because this kitshn never writes one.
    (doc: Copy) => rows(doc, "secrets", { columns: ["name", "value"], rows: [["ssh-ca", "x"]] }),
  ])
    await inEmpty(async (storage) => {
      await expect(returnInto(storage, await changed(copy, change as never))).rejects.toThrow(newer);
      expect(tablesOf(storage.sql)).toEqual([]);
    });
});

it("differs between two copies of one state only in the time and the seal", () =>
  filled(true, async ({ sql }) => {
    const first = textOf(await copyOf(sql));
    // The same state in another order of writes.
    const links = sql.exec("SELECT * FROM card_links").toArray();
    sql.exec("DELETE FROM card_links");
    for (const row of links.reverse())
      sql.exec("INSERT INTO card_links VALUES (?, ?, ?, ?)", ...Object.values(row));
    sql.exec("UPDATE rooms SET rowid = -rowid");
    const later = textOf(await copyOf(sql, COPIED_AT + 60_000));
    expect(later).not.toBe(first);
    const same = (text: string) => text.slice(0, text.lastIndexOf(',"at":'));
    expect(same(later)).toBe(same(first));
    expect(captureCopy(sql, ORIGIN).digest).toBe(captureCopy(sql, ORIGIN).digest);
    store.putLayout(sql, "map", { zoom: 3 });
    expect(same(textOf(await copyOf(sql)))).not.toBe(same(first));
  }));

it("takes along the tables of kitshn 2 that kitshn still reads", async () => {
  let withoutAddress: Uint8Array;
  const copy = await filled(false, async ({ sql }) => {
    sql.exec(
      "CREATE TABLE library (id TEXT PRIMARY KEY, kind TEXT, file_name TEXT, size INTEGER, content_type TEXT, current_slot INTEGER)",
    );
    sql.exec("CREATE TABLE library_addresses (kind TEXT, name TEXT, item_id TEXT)");
    sql.exec("INSERT INTO library VALUES ('page', 'page', NULL, 1, 'text/html', 1)");
    // kitshn reads this table together with the one before, also while it has no row.
    withoutAddress = await copyOf(sql);
    sql.exec(
      "INSERT INTO library_addresses VALUES ('page', 'z-first', 'page'), ('page', 'a-newest', 'page')",
    );
    return copyOf(sql);
  });
  await inEmpty(async (storage) => {
    await returnInto(storage, withoutAddress!);
    expect(storage.sql.exec("SELECT kind, name, item_id FROM library_addresses").toArray()).toEqual([]);
  });
  await inEmpty(async (storage) => {
    await returnInto(storage, copy);
    const { sql } = storage;
    expect(sql.exec("SELECT current_slot FROM library").one()).toEqual({ current_slot: 1 });
    expect(sql.exec("SELECT name FROM library_addresses ORDER BY rowid DESC LIMIT 1").one()).toEqual({
      name: "a-newest",
    });
  });
  await inEmpty(async (storage) => {
    await returnInto(storage, copy, "account-two");
    expect(store.hasTable(storage.sql, "library")).toBe(true);
  });
});

it("refuses a copy from before the oldest version that this code reads", async () => {
  const copy = await changed(await filled(false, ({ sql }) => copyOf(sql)), (doc) => ({
    ...doc,
    schema: 18,
  }));
  await inEmpty(async (storage) => {
    await expect(returnInto(storage, copy)).rejects.toThrow("no copy of a kitshn");
    expect(tablesOf(storage.sql)).toEqual([]);
  });
});

it("writes a copy of 20 MB in pieces, and refuses one that would not fit", () =>
  inEmpty(async (storage) => {
    const { sql } = storage;
    migrateV3(storage);
    const big = "ä".repeat(16_000);
    sql.exec("INSERT INTO cards (id, name) VALUES ('vault', 'Vault')");
    const add = (from: number, to: number) => {
      for (let i = from; i < to; i++)
        store.putValue(sql, { cardId: "vault", key: `KEY_${i}`, value: big, encrypted: false });
    };
    add(0, 640);
    const { chunks } = captureCopy(sql, ORIGIN);
    const bytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    expect(bytes).toBeGreaterThan(20_000_000);
    // What it holds is the copy and at most the free end of one piece.
    expect(chunks.reduce((sum, chunk) => sum + chunk.buffer.byteLength, 0)).toBeLessThan(bytes + 1_100_000);
    expect(rowsOf(textOf(joined(chunks)) + "}").values[7]?.["value"]).toBe(big);
    add(640, 1300);
    expect(() => captureCopy(sql, ORIGIN)).toThrow(`at most ${COPY_MAX_BYTES / 1_000_000} MB`);
  }));

declare global {
  interface ImportMeta {
    glob<T>(pattern: string, options: object): Record<string, T>;
  }
}
// Vite refuses the plain name of a file without an ending here, so this is a pattern.
const [installer] = Object.values(
  import.meta.glob<string>("../public/instal[l]", { query: "?raw", import: "default", eager: true }),
);
/** Every form that kitshn ever wrote, as files. */
const stored = import.meta.glob<string>("./copies/*.txt", { query: "?raw", import: "default", eager: true });

describe("a stored copy", () => {
  it("has a form that the installer takes too, and no later one", () => {
    expect(installer).toContain(`.form <= ${COPY_FORM}'`);
  });

  it.each(Object.keys(stored))("comes back once its kitshn had changed over, and else not: %s", (file) =>
    inEmpty(async (storage) => {
      const bytes = new TextEncoder().encode(stored[file]);
      const refused = { code: "not-changed-over" };
      if (!file.includes("-on-")) await expect(returnInto(storage, bytes)).rejects.toMatchObject(refused);
      const says = (more: object) => changed(bytes, (copy) => ({ ...copy, ...more }));
      await expect(
        returnInto(storage, await says({ schema: 21, combinedApprovals: false })),
      ).rejects.toMatchObject(refused);
      expect(tablesOf(storage.sql)).toEqual([]);
      await returnInto(
        storage,
        file.includes("-on-") ? bytes : await says({ schema: 21, combinedApprovals: true }),
      );
      const { sql } = storage;
      expect(loadGraph(sql).cards.get("shop")?.placeId).toBe("box");
      expect(store.membersOf(sql, "friends")).toEqual(["bob", "eve"]);
      // One from before the Screen and the views gets them as an update does, once.
      const { cards, wires } = loadGraph(sql);
      expect([...cards.values()].map(screenTiles).filter(Boolean)).toEqual([FIRST_TILES]);
      expect([...wires.keys()].filter((id) => id.startsWith("view:")).sort()).toEqual([
        "view:list",
        "view:map",
      ]);
      const { value } = store.getValue(sql, "vault", "TOKEN")!;
      expect(await open(await storeKey(RECOVERY_KEY), "vault", "TOKEN", value)).toBe(SECRET);
      // An approval from before "may approve their own requests" allowed it. A later one says what it says.
      const asks = identityEnabled(sql) ? sql.exec("SELECT * FROM wire_requirements").toArray() : [];
      expect(asks.length > 0).toBe(file.includes("schema-21"));
      if (asks.length > 0) {
        const both = store.extendedWires(sql).find(({ id }) => id === "w-both");
        expect(both?.approvals).toEqual([
          { kind: "approval", memberId: "ana", self: !stored[file]!.includes(String.raw`\"self\":false`) },
        ]);
      }
      // Nothing of it was lost on the way, but the links that only proxies had.
      const goes = (table: string, row: unknown) =>
        table === "card_links" && JSON.stringify(row).includes('"uses"');
      const before = rowsOf(stored[file]!);
      const after = copiedRows(sql) as Record<string, unknown[]>;
      // It says nothing of the tables that kitshn 2 had for itself.
      for (const table of LEFT_TABLES) expect(store.hasTable(sql, table), table).toBe(false);
      expect("worker_storage" in before).toBe(file.includes("kitshn-2"));
      for (const [table, rows] of Object.entries(before).filter(([table]) => !LEFT_TABLES.includes(table)))
        expect(after[table]!.length, table).toBeGreaterThanOrEqual(
          rows.filter((row) => !goes(table, row)).length,
        );
    }),
  );

  it("exists for the form of today", () =>
    filled(true, async ({ sql }) => {
      const text = textOf(await copyOf(sql));
      const { form, schema, combinedApprovals, tables } = JSON.parse(text) as Copy;
      expect(combinedApprovals).toBe(true);
      const shape = JSON.stringify(Object.entries(tables).map(([name, { columns }]) => [name, columns]));
      const file = `./copies/form-${form}-schema-${schema}-on-${createHash("sha256").update(shape).digest("hex").slice(0, 8)}.txt`;
      if (Object.hasOwn(stored, file)) return;
      // Outside of CI this writes the file.
      await expect(text).toMatchFileSnapshot(file);
      throw new Error(`The form of a copy changed. Commit the new file ${file}, and keep the older ones.`);
    }));
});
