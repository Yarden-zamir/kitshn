// People go on after an update. Each database here is one that an older kitshn left, made by its own code, so it holds
// what that version wrote and lacks what it did not know. Whoever made an app deploys it again, shares it, and so on.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureCopy, openCopy } from "../src/v3/kernel/copy.ts";
import { testClock } from "./clock.ts";
import { copyOf, ORIGIN, RECOVERY_KEY } from "./copy.ts";
import { inDb, testEnv } from "./kernel.ts";
import { tablesOf } from "./installation.ts";
import worker, { testDatabase, TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER } from "./v3-kernel-worker.ts";

const databases = import.meta.glob<string>("./databases/used/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
});

const [changelog] = Object.values(
  import.meta.glob<string>("../../../CHANGELOG.md", { query: "?raw", import: "default", eager: true }),
);
/** The last three supported versions, newest first. One whose text still has a part to write is not out yet. */
const supported = changelog!
  .split(/^## (?=\d)/m)
  .slice(1)
  .filter((section) => !section.includes("<!--"))
  .map((section) => section.slice(0, section.indexOf("\n")).trim())
  .slice(0, 3);
/** The one that starts with kitshn 2 stays for good: only such an app does not say its repository. */
const FROM_KITSHN_2 = "2026-12-23";
const fileOf = (name: string) => `./databases/used/${name}.sql`;

const ana = { verifier: "person", externalId: "ana@example.com", passkeyApp: true };
const bob = { verifier: "person", externalId: "bob@example.com", passkeyApp: false };
const repo = (name: string, oidcRepoId: string) => ({
  verifier: "repo",
  externalId: `acme/${name}`,
  passkeyApp: false,
  oidcRepoId,
  oidcOwner: "acme",
  oidcRunId: "9001",
  oidcRunAttempt: "1",
  oidcEvent: "push",
  oidcRef: "refs/heads/main",
});
const pullRequest = { oidcEvent: "pull_request", oidcPr: 7, oidcHeadRef: "topic", preview: true };

/** Each app of the databases, by the name of its card: who deploys it, and what they send. */
type App = { id?: string; claim?: object; key?: string; driver: string; host: string };
const apps: Record<string, App> = {
  // From kitshn 2. Such a card does not say which repository it belongs to.
  shop: { id: "777", driver: "compose", host: "shop.example.com" },
  api: { id: "778", driver: "cf-worker", host: "api.example.com" },
  // From kitshn 3.
  web: { id: "779", driver: "cf-worker", host: "web.example.com" },
  // From a computer, since 3.0.
  desk: { claim: { repo: "acme/desk" }, driver: "cf-worker", host: "desk.example.com" },
  "desk late": { claim: { repo: "acme/desk" }, key: "late", driver: "cf-worker", host: "late.example.com" },
  notes: {
    claim: { folder: "0123456789abcdef".repeat(4), name: "notes" },
    driver: "cf-worker",
    host: "notes.example.com",
  },
};
/** What each version since 3.1 leaves: one more app of a repository, and one more from a computer. */
const appsOf = (version: string) => {
  const key = `v${version.replaceAll(".", "-")}`;
  const app = { key, driver: "cf-worker" };
  return {
    [`web ${key}`]: { ...app, id: "779", host: `web-${key}.example.com` },
    [`desk ${key}`]: { ...app, claim: { repo: "acme/desk" }, host: `desk-${key}.example.com` },
  };
};
for (const version of supported) if (version !== "3.0") Object.assign(apps, appsOf(version));

/** The name of the version that leaves its database now. Empty in an ordinary run. */
const { LEAVES } = testEnv as unknown as { LEAVES: string };
let object = "";
async function op(who: { readonly passkeyApp: boolean }, name: string, input: object) {
  const request = new Request(`https://kit.example.com/op/${who.passkeyApp ? "passkey/" : ""}${name}`, {
    method: "POST",
    headers: { [TEST_OBJECT_HEADER]: object, [TEST_IDENTITY_HEADER]: JSON.stringify(who) },
    body: JSON.stringify(input),
  });
  return (await worker.fetch(request, testEnv)).json();
}
/** All of a database as statements, with a line `--` between them, as `testDatabase` takes it. */
function databaseOf(sql: SqlStorage): string {
  const value = (of: SqlStorageValue) =>
    of instanceof ArrayBuffer
      ? `X'${[...new Uint8Array(of)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}'`
      : typeof of === "string"
        ? `'${of.replaceAll("'", "''")}'`
        : String(of);
  const made = (type: string) =>
    sql
      .exec<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type=? AND sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'",
        type,
      )
      .toArray()
      .map((row) => row.sql + ";");
  const rows = tablesOf(sql).flatMap((table) => {
    const columns = sql
      .exec<{ name: string }>(`SELECT name FROM pragma_table_xinfo('${table}') WHERE hidden = 0`)
      .toArray()
      .map(({ name }) => `"${name}"`)
      .join();
    return sql
      .exec(`SELECT ${columns} FROM "${table}"`)
      .toArray()
      .map((row) => `INSERT INTO "${table}" (${columns}) VALUES (${Object.values(row).map(value).join()});`);
  });
  const first = `-- A kitshn in use, as kitshn ${LEAVES} left it. Never edit it.\nPRAGMA defer_foreign_keys = ON;`;
  return [first, ...made("table"), ...rows, ...made("index"), ...made("trigger")].join("\n--\n") + "\n";
}
/** The ID of each card, by its name. */
const cards = () =>
  inDb(object, (sql) =>
    Object.fromEntries(
      sql
        .exec<{ name: string; id: string }>("SELECT name, id FROM cards")
        .toArray()
        .map(({ name, id }) => [name, id]),
    ),
  );

/** An hour after the last change of this database, so what had an end then still has it. */
function open(text: string) {
  object = crypto.randomUUID();
  testDatabase.text = text;
  const times = [...text.matchAll(/^INSERT INTO "changes" .*? VALUES \(\d+,(\d+),/gm)].map(([, at]) =>
    Number(at),
  );
  testClock(() => Math.max(...times) + 60 * 60_000);
}
afterEach(() => {
  testDatabase.text = "";
  vi.restoreAllMocks();
});

describe.each(Object.entries(databases))("after an update of %s", (_, text) => {
  beforeEach(() => open(text));

  it("deploys each app again to its own card, from its repository or from the computer", async () => {
    const before = await cards();
    // Every card that runs something, without the previews.
    const there = await inDb(object, (sql) =>
      sql
        .exec<{ name: string }>(
          `SELECT name FROM cards c JOIN card_capabilities w ON w.card_id=c.id AND w.capability='workload'
            WHERE NOT EXISTS (SELECT 1 FROM card_links l WHERE l.from_card_id=c.id AND l.relation='preview_of')`,
        )
        .toArray(),
    );
    for (const { name } of there) {
      const { id, claim, key = "app", driver, host } = apps[name]!;
      const cardId = before[name];
      const who = id === undefined ? ana : repo(name.split(" ")[0]!, id);
      const call = { key, driver, hostnames: [host], ...(claim && { claim }) };
      const own = { ok: true, data: { cardId, created: false } };
      // A pull request can come before the next deploy of the main branch.
      const pr = { ...who, ...pullRequest };
      if (id !== undefined)
        expect(await op(pr, "deploy.ensure_card", { ...call, hostnames: [] }), name).toMatchObject(own);
      for (const _ of ["the first", "the next"])
        expect(await op(who, "deploy.ensure_card", call), name).toMatchObject(own);
      if (id !== undefined) {
        const preview = { cardId, pr: 7, hostname: `${name.replace(" ", "-")}-pr-7.example.com` };
        expect(await op(pr, "deploy.preview_ensure", preview), name).toMatchObject({ ok: true });
      }
    }
  });

  it("gives an app that comes again after a deletion another card", async () => {
    const { shop } = await cards();
    expect(await op(ana, "card.delete", { cardId: shop })).toMatchObject({ ok: true });
    const call = { key: "app", driver: "cf-worker", hostnames: ["shop.example.com"] };
    // For its repository it is a new app now, so somebody is asked.
    expect(await op(repo("shop", "777"), "deploy.ensure_card", call)).toMatchObject({
      ok: false,
      askId: expect.any(String),
    });
    const made = await op(ana, "deploy.ensure_card", { ...call, claim: { repo: "acme/shop" } });
    expect(made).toMatchObject({ ok: true, data: { created: true } });
    expect(made).not.toMatchObject({ data: { cardId: shop } });
  });

  it("shares what was there, and Undo brings back what somebody deleted before", async () => {
    const { web, blog } = await cards();
    for (const targetId of [web, blog]) {
      const who = [{ create: { verifier: "person", externalId: "new@example.com" } }];
      const how = { level: "view", ops: null, needsPasskey: false, asks: null, endsAt: null };
      const share = { targetKind: "card", targetId, who, ...how };
      expect(await op(ana, "wire.share", share)).toMatchObject({ ok: true });
    }
    const changeId = await inDb(object, (sql) =>
      String(
        sql.exec<{ id: number }>("SELECT id FROM changes WHERE summary GLOB 'card.delete Gone*'").one().id,
      ),
    );
    expect(await op(ana, "change.undo", { changeId })).toMatchObject({ ok: true });
    expect(await cards()).toHaveProperty("Gone");
  });

  it("asks again for what waited, and keeps the keys, also in a copy", async () => {
    const { blog, "web keys": vault } = await cards();
    expect(await op(bob, "card.set_tags", { cardId: blog, tags: ["archived"] })).toMatchObject({
      ok: false,
      askId: expect.any(String),
    });
    expect(await op(ana, "secrets.list", { cardId: vault })).toMatchObject({
      ok: true,
      data: { keys: [{ key: "API_KEY", secret: true }] },
    });
    const bytes = await inDb(object, (sql) => copyOf(sql));
    await expect(openCopy(bytes, RECOVERY_KEY)).resolves.toBeTruthy();
    // Nothing that an older version left is unknown to a copy.
    expect(await inDb(object, (sql) => captureCopy(sql, ORIGIN).unknown)).toEqual([]);
  });
});

it.skipIf(LEAVES)("holds a database of each of the last three supported versions, and of kitshn 2", () => {
  // pnpm --filter @kitshn/edge run older-database <version>
  expect(Object.keys(databases).toSorted()).toEqual([FROM_KITSHN_2, ...supported].map(fileOf).toSorted());
});

it.runIf(LEAVES)("leaves its database, for the tests of later versions", async () => {
  const last = supported.map((name) => databases[fileOf(name)]).find((text) => text !== undefined);
  open(last!);
  const ok = async (...call: Parameters<typeof op>) =>
    expect(await op(...call), call[1]).toMatchObject({ ok: true });
  // The repository may make apps in this Room, so nobody has to say yes to a new one.
  const room = { targetKind: "room", targetId: "circle:friends", who: "repo:acme/web", level: "control" };
  await ok(ana, "wire.set", {
    wireId: null,
    ...room,
    ops: null,
    needsPasskey: false,
    asks: null,
    endsAt: null,
  });
  for (const { id, claim, key, driver, host } of Object.values<App>(appsOf(LEAVES))) {
    const call = {
      key,
      driver,
      hostnames: claim ? [host] : [],
      ...(claim ? { claim } : { suggest: { room: "friends" } }),
    };
    await ok(id === undefined ? ana : repo("web", id), "deploy.ensure_card", call);
  }
  const text = await inDb(object, databaseOf);
  await expect(text).toMatchFileSnapshot(fileOf(LEAVES));
});
