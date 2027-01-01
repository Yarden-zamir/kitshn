// An update from an old release, and from a copy that it made, with everything that people have in it, and a new
// installation from nothing. The releases are the real ones, each with its own installer, and only Cloudflare is a stand-in.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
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
  /** 22 December 2026: the oldest one that kitshn 3.1 updates at once. */
  b01d1f5f7393: {
    "kitshn-edge.tar.gz": "f059a873ce90b343e66b69699a57a3996c92e2359201b8646b0a3376a2c0f2b0",
    "kitshn-install.sh": "bc31a7664c235876a8e40ba627269b3498fd5ae9d2142bd3fcebd3e14f5a90b9",
  },
  /** 27 December 2026. */
  "22cfa4ad479d": {
    "kitshn-edge.tar.gz": "1ff8f0bb470e27340c62acbdfaa660a0712bd6ef007f95c766f7d8d4526c8bc4",
    "kitshn-install.sh": "85700ec6d9b8f3f08b1181bac03485a48065f6479c5b894918ad9fa0e44b6fe3",
  },
  /** kitshn 3.1, which changes an older one over to its approvals. */
  "9773de82be56": {
    "kitshn-edge.tar.gz": "0683abf091dfc500d5207391b67f844c88380ffe8c96e349ee6f4f03a9ce58f3",
    "kitshn-install.sh": "9d01a826446b2cd7724394001f70b514f9701537ece00c35a6c5df19cf18ea24",
  },
} as const;
type Old = keyof typeof RELEASES;
/** The one that the installer names. After a change there, it needs its checksums above. */
const [, NAME, OVER] = /OVER_NAME=(\S+) OVER_BUILD=edge-(\S+)/.exec(
  readFileSync(join(import.meta.dirname, "../../public/install"), "utf8"),
) as unknown as [string, string, Old];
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
  buildRelease(release);
}, 300_000);
/** Each old kitshn that is at 3.1 and waits there, and what was in it. They wait at the same time, two minutes each. */
const waiting = new Map<Old, Awaited<ReturnType<typeof reaches31>>>();
const waits = (one: LocalCloudflare) => [...waiting.values()].some(({ account }) => account === one);
afterEach(async () => {
  if (!waits(cloudflare)) await cloudflare.stop();
});
afterAll(async () => {
  for (const { account } of waiting.values()) await account.stop();
  rmSync(release.dir, { recursive: true, force: true });
});

/** A read asks somebody only with a reason, and an older kitshn takes one too. */
const WHY = { "x-kitshn-intent": "To%20sign%20a%20release" };
const call = async (who: string, name: string, input: object, passkey = false) =>
  (await (
    await cloudflare.as(who, `/op/${passkey ? "passkey/" : ""}${name}`, input, passkey, "POST", WHY)
  ).json()) as {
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
async function fill() {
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
  await op("member.set", { memberId: null, name: "Bob", kind: "identity", leafIds: [bob, phone] });
  const { memberId: friends } = await op("member.set", {
    memberId: null,
    name: "Friends",
    kind: "set",
    memberIds: [bob],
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
  const layout = await cloudflare.as(ANA, "/api/layout", { scope: "map", body: { zoom: 2 } }, false, "PUT");
  expect(layout.status, await layout.text()).toBe(200);
  return { vault, page, team };
}
type Filled = Awaited<ReturnType<typeof fill>>;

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

const BEFORE_31 = ["b01d1f5f7393", "22cfa4ad479d"] as const;
/** An old release with data, and 3.1 over it. The second half is the last test of this file. */
async function reaches31(old: Old) {
  await start(old);
  const filled = await fill();
  const older = await works(filled);
  const before = data();

  // Without 3.1 the version from before runs again, with the same data.
  cloudflare.waitsAtOnce = true;
  const early = await cloudflare.install({ KITSHN_BUNDLE: release.tarball });
  expect(early.status, early.text).toBe(3);
  expect(early.text).toContain("bbbbbbbbbbbb does not start here");
  expect(early.text).toContain("It changed none of your data.");
  expect(early.text).toContain(
    `Take three steps:\n1. Install kitshn ${NAME}, with the same settings:\n  curl `,
  );
  expect(early.text).toContain(`/edge-${OVER}/kitshn-install.sh`);
  expect(cloudflare.variable("KITSHN_VERSION")).toBe(old);
  expect(lost(before.map, data().map, stays)).toEqual([]);
  expect(data().sites).toEqual(before.sites);
  await works(filled);

  const between = await cloudflare.install(
    { KITSHN_BUNDLE: file(OVER, "kitshn-edge.tar.gz") },
    undefined,
    file(OVER, "kitshn-install.sh"),
  );
  expect(between.status, between.text).toBe(0);
  return { account: cloudflare, filled, older, before };
}
it.each(BEFORE_31)(
  "a kitshn of the release %s needs 3.1 first, and takes it",
  { timeout: 120_000 },
  async (old) => void waiting.set(old, await reaches31(old)),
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
    // The page of the map is the first that anybody opens here.
    const map = (await (await cloudflare.map(ANA)).json()) as Record<string, { name: string }[]>;
    expect(map["rooms"]!.map(({ name }) => name)).toContain("Private");
    expect(map["cards"]!.map(({ name }) => name)).toContain("Cloudflare edge");
    expect((await cloudflare.map(BOB)).status).toBe(403);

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

it.each(BEFORE_31)(
  "a kitshn of the release %s goes on from 3.1 and keeps everything, also in a copy",
  { timeout: 480_000 },
  async (old) => {
    const { account, filled, older, before } = waiting.get(old)!;
    waiting.delete(old);
    cloudflare = account;
    // It waits until the rules of the machines ran out, two minutes.
    const state = async () => (await op("identity.status", {}))["state"];
    await expect.poll(state, { timeout: 240_000, interval: 2000 }).toBe("on");

    const update = await cloudflare.install({ KITSHN_BUNDLE: release.tarball });
    expect(update.status, update.text).toBe(0);
    expect(cloudflare.variable("KITSHN_VERSION")).toBe("bbbbbbbbbbbb");
    expect(lost(before.map, data().map, staysLater)).toEqual([]);
    expect(before.sites.flatMap((site, at) => lost(site, data().sites[at]!, () => true))).toEqual([]);
    // The request that was open ended, and the same call asks anew.
    const rows = (table: string) => data().map[table]!;
    expect(rows("asks").map(({ id, state }) => [id, state])).toEqual([[older, "expired"]]);
    const asked = await works(filled);
    expect(rows("request_parents").map(({ id, closed }) => [id, closed])).toEqual([[asked, null]]);

    // Its copy brings a new kitshn back.
    const { name } = await op("copies.make", {}, true);
    const copy = await cloudflare.as(ANA, "/op/passkey/copies.read", { name }, true);
    const path = join(release.dir, "copy.json");
    writeFileSync(path, Buffer.from(await copy.arrayBuffer()));
    const then = data().map;
    const key = cloudflare.variable("KITSHN_STORES_KEY")!;
    await cloudflare.stop();
    cloudflare = await new LocalCloudflare(release.tarball).start();
    const back = await cloudflare.install({ KITSHN_IMPORT: path, KITSHN_IMPORT_KEY: key });
    expect(back.status, back.text).toBe(0);
    // This kitshn has a key of its own, so `works` reads the secret in place of its row.
    // It also draws the number of its trust settings anew.
    const kept = (table: string, row: Row) =>
      table !== "trust_settings" && moves(table, row) && row["encrypted"] !== 1;
    expect(lost(then, data().map, kept)).toEqual([]);
    await op("pause.set", { paused: false }, true);
    // The rows of a Site are in no copy.
    await works(filled, false);
  },
);
