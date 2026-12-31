// An update from an old release, and from a copy that it made, with everything that people have in it, and a new
// installation from nothing. The releases are the real ones, each with its own installer, and only Cloudflare is a stand-in.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CLIENT_HEADER, CLIENT_VERSION } from "@kitshn/core";
import { sendRelease } from "@kitshn/core/publish";
import { type Fate, fateOfKind, fateOfMeta, isCopied, TABLE_FATES } from "./db/moves.ts";
import { buildRelease, LocalCloudflare, releaseFolder } from "./local-cloudflare.fixture.ts";

/** The SHA-256 of what this test runs, so that it is the same each time. */
const RELEASES = {
  /** The last hours without the key of the check: no update can start from it. */
  "28986c37d9bd": {
    "kitshn-edge.tar.gz": "f99a082c71c3a900da1a8ef26b56c006e14982d61aad0e8c9c868a6a8c27157c",
    "kitshn-install.sh": "98c5c4b2fb0138677b556a51f824a13924701dd4ec85b66ffb4ad91bbdf79fcd",
  },
  /** 22 December 2026: the oldest one that this version updates at once. */
  b01d1f5f7393: {
    "kitshn-edge.tar.gz": "f059a873ce90b343e66b69699a57a3996c92e2359201b8646b0a3376a2c0f2b0",
    "kitshn-install.sh": "bc31a7664c235876a8e40ba627269b3498fd5ae9d2142bd3fcebd3e14f5a90b9",
  },
  /** 23 December 2026: the first one that keeps copies. */
  fbd084731e73: {
    "kitshn-edge.tar.gz": "6a0eadb2e214b810a9275730cd6ca40b2b2e8d187aafff1236e1d6a751f0df46",
    "kitshn-install.sh": "9594e973d65a2cdb798d798016fbe1a1c837b7eb33588458f8838bf39cd280e9",
  },
  /** 27 December 2026. */
  "22cfa4ad479d": {
    "kitshn-edge.tar.gz": "1ff8f0bb470e27340c62acbdfaa660a0712bd6ef007f95c766f7d8d4526c8bc4",
    "kitshn-install.sh": "85700ec6d9b8f3f08b1181bac03485a48065f6479c5b894918ad9fa0e44b6fe3",
  },
  /** 30 December 2026: one of the last in which a person could turn combined approvals off. */
  "96967bf91922": {
    "kitshn-edge.tar.gz": "51b3270bb3ffc366d20590ad4f9dc3ba8b3700b58c1e157ce2b7bb0d081d48c5",
    "kitshn-install.sh": "744d5135b5d28c77c373b3e3485c7f752bb7250a606828c8c108533e6c0bd5ef",
  },
} as const;
type Old = keyof typeof RELEASES;
const ANA = "ana@example.com";
const BOB = "bob@example.com";
const SECRET = "s3cret-of-the-shop";

const release = releaseFolder();
const file = (old: Old, name: string) => join(release.dir, old, name);
let cloudflare: LocalCloudflare;
beforeAll(async () => {
  for (const [old, files] of Object.entries(RELEASES)) {
    mkdirSync(join(release.dir, old));
    for (const [name, sum] of Object.entries(files)) {
      const url = `https://github.com/Yarden-zamir/kitshn/releases/download/edge-${old}/${name}`;
      const to = file(old as Old, name);
      execFileSync("curl", [
        "-fsSL",
        "--retry",
        "5",
        "--retry-all-errors",
        "--max-time",
        "60",
        url,
        "-o",
        to,
      ]);
      expect(createHash("sha256").update(readFileSync(to)).digest("hex"), name).toBe(sum);
    }
  }
  // Nobody waits until the rules of older machines ran out.
  buildRelease(release, (worker) => {
    const wait = /\bDRAIN_MS\d* = LEASE_MS\d* \+ [\de]+/g;
    expect(worker.match(wait)).toHaveLength(1);
    return worker.replace(wait, (found) => `${found.split("=")[0]}= 5000`);
  });
}, 300_000);
afterEach(() => cloudflare.stop());
afterAll(() => rmSync(release.dir, { recursive: true, force: true }));

const call = async (who: string, name: string, input: object, passkey = false) =>
  (await (await cloudflare.as(who, `/op/${passkey ? "passkey/" : ""}${name}`, input, passkey)).json()) as {
    ok: boolean;
    askId?: string;
    data: Record<string, any>;
    error?: { code: string; message: string };
  };
const op = async (name: string, input: object, passkey = false) => {
  const answer = await call(ANA, name, input, passkey);
  expect(answer, `${name} ${JSON.stringify(answer.error)}`).toMatchObject({ ok: true });
  return answer.data;
};

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;
const tables = (path: string): Tables => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const names = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*'",
      )
      .all();
    return Object.fromEntries(
      names.map(({ name }) => [name, db.prepare(`SELECT * FROM "${String(name)}"`).all()]),
    );
  } finally {
    db.close();
  }
};
const data = () => ({
  map: tables(cloudflare.databases("Kitshn")[0]!),
  sites: cloudflare.databases("SiteDO").map(tables),
});

/** Each row of `before` that `now` does not have. A newer version can add columns. */
const lost = (before: Tables, now: Tables, keeps: (table: string, row: Row) => boolean) =>
  Object.entries(before).flatMap(([table, rows]) =>
    rows
      .filter((row) => keeps(table, row))
      .filter(
        (row) =>
          !(now[table] ?? []).some((each) =>
            Object.entries(row).every(
              ([column, value]) => JSON.stringify(each[column]) === JSON.stringify(value),
            ),
          ),
      )
      .map((row) => `${table} ${JSON.stringify(row)}`),
  );
/** `kernel/copy.ts` says what kitshn finds out again. Everything else stays in an update, also History and Jobs. */
const fate = (table: string, row: Row) =>
  table === "meta"
    ? fateOfMeta(String(row["key"]))
    : table === "plugin_kv"
      ? fateOfKind(String(row["plugin_kind"]))
      : TABLE_FATES[table as keyof typeof TABLE_FATES];
const stays = (table: string, row: Row) =>
  // What Cloudflare has, and which copy is the last one: the new version compares the first and makes another copy.
  table !== "cf_objects" && row["key"] !== "installation_copy" && fate(table, row) !== "again";
/** After the change-over: it ended the open request, and keeps other notes about itself. */
const staysLater = (table: string, row: Row) =>
  table !== "asks" && !/^identity-(move|switch)/.test(String(row["key"])) && stays(table, row);
const moves = (table: string, row: Row) => stays(table, row) && isCopied(fate(table, row) as Fate | null);

/** Puts one of each thing into an old kitshn, through its own operations. */
async function fill(old: Old) {
  /** Who comes into a group, as this release takes it. */
  const who = (name: "leafIds" | "memberIds", ids: readonly unknown[]) => ({
    [old === "96967bf91922" ? "add" : name]: ids,
  });
  const { roomId: team } = await op("room.create", { name: "Team", parentRoomId: null });
  const { roomId: tools } = await op("room.create", { name: "Tools", parentRoomId: team });
  const card = async (name: string, roomId: string, capabilities: object) =>
    (await op("card.create", { name, roomId, placeId: null, capabilities }))["cardId"] as string;
  const vault = await card("Vault", team, { values_meta: {} });
  const page = await card("Page", tools, { workload: { driver: "site", hostname: "page.example.com" } });
  await op("secrets.set", { cardId: vault, key: "TOKEN", value: SECRET, preview: false });
  await op("values.set", { cardId: vault, key: "PORT", value: "8080", preview: false });
  await op("site.configure", { cardId: page, active: { kv: true, collections: { notes: {} } } });
  const row = { cardId: page, collection: "notes", action: "create", data: { text: "the first note" } };
  await op("site.rows_mutate", row);
  await op("site.kv_set", { cardId: page, key: "mark", value: "pressed" });

  const person = { memberId: null, kind: "leaf", verifier: "person" };
  const { memberId: bob } = await op("member.set", { ...person, name: "Bob", externalId: BOB });
  const { memberId: phone } = await op("member.set", {
    ...person,
    name: "Bob",
    externalId: "bob@example.org",
  });
  await op("member.set", { memberId: null, name: "Bob", kind: "identity", ...who("leafIds", [bob, phone]) });
  const { memberId: friends } = await op("member.set", {
    memberId: null,
    name: "Friends",
    kind: "set",
    ...who("memberIds", [bob]),
  });
  const share = { wireId: null, ops: null, needsPasskey: false, asks: null, endsAt: null };
  await op("wire.set", { ...share, targetKind: "card", targetId: page, who: friends, level: "use" });
  await op("wire.set", {
    ...share,
    targetKind: "card",
    targetId: vault,
    who: bob,
    level: "control",
    ops: ["secrets.read.*"],
    asks: "owners",
    endsAt: Date.now() + 30 * 24 * 60 * 60_000,
  });
  await op("wire.set", {
    ...share,
    targetKind: "room",
    targetId: tools,
    who: bob,
    level: "control",
    needsPasskey: true,
  });
  // Later releases keep places only for a Screen.
  if (old !== "96967bf91922") {
    const layout = await cloudflare.as(ANA, "/api/layout", { scope: "map", body: { zoom: 2 } }, false, "PUT");
    expect(layout.status, await layout.text()).toBe(200);
  }
  return { vault, page, team };
}
type Filled = Awaited<ReturnType<typeof fill>>;

const state = async () => (await op("identity.status", {}))["state"];
const changesOver = () => expect.poll(state, { timeout: 60_000, interval: 1000 }).toBe("on");

/** What each share still opens, asks and refuses. Returns the request of Bob. */
async function works({ vault, page, team }: Filled, site = true) {
  expect(await op("secrets.read", { cardId: vault, key: "TOKEN" })).toEqual({ value: SECRET });
  expect(await op("values.read", { cardId: vault, key: "PORT" })).toMatchObject({ value: "8080" });
  if (site) {
    const notes = { cardId: page, collection: "notes" };
    const list = await call(BOB, "site.rows_list", notes);
    expect(list.data["rows"], JSON.stringify(list)).toMatchObject([{ data: { text: "the first note" } }]);
    expect((await op("site.kv_get", { cardId: page, key: "mark" }))["value"]).toBe("pressed");
  }
  const asks = await call(BOB, "secrets.read", { cardId: vault, key: "TOKEN" });
  expect([asks.ok, typeof asks.askId], JSON.stringify(asks)).toEqual([false, "string"]);
  const passkey = await call(BOB, "site.configure", { cardId: page, active: { kv: true, collections: {} } });
  expect(passkey.error?.code, JSON.stringify(passkey)).toBe("passkey");
  const no = await call(BOB, "room.create", { name: "Mine", parentRoomId: team });
  expect([no.error?.code, no.askId], JSON.stringify(no)).toEqual(["refused", undefined]);
  return asks.askId!;
}

const start = async (old: Old) => {
  cloudflare = await new LocalCloudflare(file(old, "kitshn-edge.tar.gz")).start();
  const { status, text } = await cloudflare.install({}, undefined, file(old, "kitshn-install.sh"));
  expect(status, text).toBe(0);
  await cloudflare.as(ANA, "/api/state");
};

it(
  "stops at a release that is too old, in words, before the first change",
  { timeout: 240_000 },
  async () => {
    await start("28986c37d9bd");
    const before = data();
    const writes = cloudflare.writes.length;
    const { status, text } = await cloudflare.install({ KITSHN_BUNDLE: release.tarball });
    expect(status, text).toBe(1);
    expect(text).toContain(
      "this kitshn is from before 22 December 2026, and this version cannot read data that old. Nothing changed. Take two steps:\n1. Install the version of 24 December 2026",
    );
    expect(cloudflare.writes.slice(writes).filter((write) => !write.endsWith("/query"))).toEqual([]);
    expect(data()).toEqual(before);
  },
);

describe.each(["b01d1f5f7393", "22cfa4ad479d"] as const)("a kitshn of the release %s", (old) => {
  it(
    "keeps everything in the update, gets combined approvals, and an older build over it goes back",
    { timeout: 600_000 },
    async () => {
      await start(old);
      const filled = await fill(old);
      const older = await works(filled);
      const before = data();

      const update = await cloudflare.install({ KITSHN_BUNDLE: release.tarball });
      expect(update.status, update.text).toBe(0);
      expect(before.sites.flatMap((site, at) => lost(site, data().sites[at]!, () => true))).toEqual([]);
      await changesOver();
      expect(lost(before.map, data().map, staysLater)).toEqual([]);
      // The request that was open ended, and the same call asks anew.
      const rows = (table: string) => data().map[table]!;
      expect(rows("asks").map(({ id, state }) => [id, state])).toEqual([[older, "expired"]]);
      const asked = await works(filled);
      expect(rows("request_parents").map(({ id, closed }) => [id, closed])).toEqual([[asked, null]]);

      const newer = data();
      cloudflare.waitsAtOnce = true;
      const back = await cloudflare.install({ KITSHN_BUNDLE: file(old, "kitshn-edge.tar.gz") });
      expect(back.status, back.text).toBe(3);
      expect(back.text).toContain(`the check of ${old} failed: the map does not load its data.`);
      expect(back.text).toContain(
        "went back to bbbbbbbbbbbb: its code, variables and secrets. It passes the same check.",
      );
      expect(cloudflare.variable("KITSHN_VERSION")).toBe("bbbbbbbbbbbb");
      expect(lost(newer.map, data().map, staysLater)).toEqual([]);
      expect(data().sites).toEqual(newer.sites);
      await works(filled);
    },
  );
});

it.each([
  ["said no to them before they came on", false],
  ["turned them off again", true],
])(
  "an update brings combined approvals to a kitshn whose owner %s, and keeps everything",
  { timeout: 600_000 },
  async (_, wereOn) => {
    await start("96967bf91922");
    // This release waits its two minutes.
    if (wereOn) await expect.poll(state, { timeout: 240_000, interval: 2000 }).toBe("on");
    const { offConfirm } = await op("identity.status", {});
    await op("identity.set", { enabled: false, ...(offConfirm === null ? {} : { confirm: offConfirm }) });
    expect(await op("identity.status", {})).toMatchObject({ state: "off", moves: false });
    const filled = await fill("96967bf91922");
    await works(filled);
    const before = data();
    const login = await cloudflare.login({ email: BOB }, cloudflare.variable("ACCESS_ADMIN_AUD")!);

    const update = await cloudflare.install({ KITSHN_BUNDLE: release.tarball });
    expect(update.status, update.text).toBe(0);
    await changesOver();
    expect(lost(before.map, data().map, staysLater)).toEqual([]);
    expect(before.sites.flatMap((site, at) => lost(site, data().sites[at]!, () => true))).toEqual([]);
    await works(filled);
    // Nobody signs in again: the command line gets a login of kitshn for the sign-in from before (`renew`).
    const renewed = await cloudflare.visit("/api/identity/capabilities", {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": login,
        "content-type": "application/json",
        [CLIENT_HEADER]: `cli/${CLIENT_VERSION}`,
      },
      body: JSON.stringify({ version: 1 }),
    });
    expect(await renewed.json()).toMatchObject({ handle: expect.any(String) });
  },
);

it.each(["fbd084731e73", "22cfa4ad479d"] as const)(
  "a copy that the release %s made comes back with everything that a person decided",
  { timeout: 600_000 },
  async (old) => {
    await start(old);
    const filled = await fill(old);
    const { name } = await op("copies.make", {}, true);
    const copy = await cloudflare.as(ANA, "/op/passkey/copies.read", { name }, true);
    const path = join(release.dir, "copy.json");
    writeFileSync(path, Buffer.from(await copy.arrayBuffer()));
    const before = data().map;
    const key = cloudflare.variable("KITSHN_STORES_KEY")!;
    await cloudflare.stop();

    cloudflare = await new LocalCloudflare(release.tarball).start();
    const back = await cloudflare.install({ KITSHN_IMPORT: path, KITSHN_IMPORT_KEY: key });
    expect(back.status, back.text).toBe(0);
    // This kitshn has a key of its own, so `works` reads the secret in place of its row.
    const kept = (table: string, row: Row) => moves(table, row) && row["encrypted"] !== 1;
    expect(lost(before, data().map, kept)).toEqual([]);
    await op("pause.set", { paused: false }, true);
    await changesOver();
    // The rows of a Site are in no copy.
    await works(filled, false);
  },
);

/** The steps of `site/install/index.html`, up to the first page that somebody else opens. */
it.each([
  ["a domain of its own", "example.com", "example.com"],
  ["a free address", "", "studio.workers.dev"],
])(
  "a new installation in an empty account with %s gives a map, and its first page is online",
  { timeout: 300_000 },
  async (_, typed, domain) => {
    cloudflare = await new LocalCloudflare(release.tarball, undefined, `kitshn.${domain}`).start();
    const { status, text } = await cloudflare.install(
      { CLOUDFLARE_API_TOKEN: "", KITSHN_HOST: "", KITSHN_OWNER_EMAILS: "" },
      `${typed}\n${ANA}\ntoken\ny\n`,
      undefined,
      "--interactive",
    );
    expect(status, text).toBe(0);
    expect(text).toContain(`Installed kitshn bbbbbbbbbbbb at https://kitshn.${domain}`);
    // "Look for the Private Room and Cloudflare edge card. Your map is ready."
    const map = (await (await cloudflare.as(ANA, "/api/state")).json()) as Record<string, { name: string }[]>;
    expect(map["rooms"]!.map(({ name }) => name)).toContain("Private");
    expect(map["cards"]!.map(({ name }) => name)).toContain("Cloudflare edge");
    expect((await cloudflare.as(BOB, "/api/state")).status).toBe(403);

    // "Publish your page", as the map does it for an Active Site (`deployActiveSite`).
    const page = readFileSync(join(import.meta.dirname, "../../../../site/install/lunch.html"));
    const address = `https://lunch.${domain}/`;
    const workload = { driver: "site", hostname: `lunch.${domain}`, name: "Lunch" };
    const card = { name: "Lunch", roomId: "private", placeId: null, capabilities: { workload } };
    const { cardId } = await op("card.create", card);
    await op("site.configure", { cardId, active: { visitorChoices: true } });
    const files = [
      {
        path: "index.html",
        contentType: "text/html",
        sha256: createHash("sha256").update(page).digest("hex"),
      },
    ];
    // kitshn looks at the address itself before it says that the release is online.
    cloudflare.internet = (request) =>
      request.url.startsWith(address) ? cloudflare.open(request.url) : new Response(null, { status: 404 });
    const sent = await sendRelease(
      { cardId, requestId: randomUUID(), manifest: { key: "site", move: false, files } as never },
      {
        call: op as never,
        upload: async (input) => {
          const login = await cloudflare.login({ email: ANA }, cloudflare.variable("ACCESS_ADMIN_AUD")!);
          const answer = await cloudflare.visit("/op/release.upload", {
            method: "POST",
            headers: {
              "cf-access-jwt-assertion": login,
              "content-type": "text/html",
              "content-length": String(page.length),
              "x-kitshn-input": JSON.stringify(input),
            },
            body: page,
          });
          const said = await answer.text();
          return JSON.parse(said).ok ? null : said;
        },
      },
    );
    expect(sent).toMatchObject({ release: { state: expect.stringMatching(/^(routing|confirmed)$/) } });
    const online = async () => {
      const { siteReleases } = (await (await cloudflare.as(ANA, "/api/state")).json()) as any;
      return siteReleases[cardId]?.state;
    };
    await expect.poll(online, { timeout: 30_000, interval: 1000 }).toBe("confirmed");

    // "Choose who can open it."
    expect((await cloudflare.open(address)).status).not.toBe(200);
    await op("wire.set", {
      wireId: null,
      targetKind: "card",
      targetId: cardId,
      who: "everyone",
      level: "view",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
    const seen = await cloudflare.open(address);
    expect([seen.status, await seen.text()]).toEqual([200, page.toString("utf8")]);
  },
);
