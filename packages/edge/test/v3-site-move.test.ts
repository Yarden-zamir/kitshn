import { runInDurableObject } from "cloudflare:test";
import { createHash } from "node:crypto";
import { SITE_FILE_KEY, SITE_FILE_MD5, SITE_MOVE_PATH, type ActiveConfig } from "@kitshn/core/active-site";
import { DEPLOY_SET_ID, jobSpecHash } from "@kitshn/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { addMemberEdge, getCard, putCard } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { resolvePublicHost } from "../src/v3/kernel/content.ts";
import { HANDOVER_MS } from "../src/v3/kernel/release.ts";
import { secretsKey, writeSecret } from "../src/v3/kernel/secrets.ts";
import { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import { snapshotDigest } from "../src/v3/shared/site-data.ts";
import { SiteDO } from "../src/v3/site/do.ts";
import worker, { type ProductionKitshnV3 } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { machine } from "./machine.ts";
import { add, bytesOf, file, object, objects, r2, shaOf, sqlOf } from "./site-files.ts";
import { DEV_ENV, dev, kernel, made, op, person, setPause, upstream, v3Env, wire } from "./worker.ts";

/**
 * A live Site gets `runsOn` and goes to a machine with its data (#912): the production Worker with its kernel, the
 * object of the Site, R2 and the reconciler. The machine and the API of Cloudflare are scripts. What the daemon does
 * with the data stands in `site-move.test.ts` of the daemon.
 */

beforeEach(() => stubAccessCerts());
afterEach(async () => {
  vi.restoreAllMocks();
  await setPause("off");
});

const inKernel = <T>(change: (sql: SqlStorage) => T | Promise<T>) =>
  runInDurableObject(kernel(), (_, state) => change(state.storage.sql));
const cloudflare = new FakeCloudflare();
/** Lets the kernel plan addresses, against a script. Needed again after each restart of it. */
const reconciles = () =>
  runInDurableObject(kernel(), (instance: ProductionKitshnV3) => {
    const inner = instance as unknown as { createCloudflare(): unknown; cloudflareOnce: unknown };
    inner.createCloudflare = () => ({
      client: cloudflare,
      zoneId: "zone-1",
      edgeScript: "kitshn",
      tunnelOf: (id: string) => (id.endsWith("no-tunnel") ? null : `tun-${id}`),
      teamName: "team",
      zone: "example.com",
      reservedHosts: new Set(),
    });
    inner.cloudflareOnce = undefined;
  });

type Input = { revision: string; digest?: string };
type Script = (input: Input) => unknown;

/** A machine of Deploy machines whose daemon takes a Site as the real one does. `scripts` replace single answers. */
async function home(name: string, protocol = V3_PROTOCOL, os = "linux x64") {
  const box = await machine(name);
  await inKernel((sql) => {
    addMemberEdge(sql, DEPLOY_SET_ID, name);
    const place = getCard(sql, name)!;
    const config = place.capabilities.place!.config as { machine: object };
    putCard(
      sql,
      card(name, { capabilities: { place: { machine: { ...config.machine, tunnelId: `tun-${name}` } } } }),
    );
  });
  const scripts: Record<string, Script | undefined> = {};
  const got: { op: string; input: Input }[] = [];
  let current: string | null = null;
  let host = "";
  let connection: Awaited<ReturnType<typeof box.daemon>>;
  const tables = () =>
    (connection.messages.findLast(({ type }) => type === "grants")?.["tables"] ?? []) as Record<
      string,
      any
    >[];
  const read = async (cardId: string, revision: string, file?: { id: string; r2Key: string }) =>
    box.send(SITE_MOVE_PATH + [cardId, revision, ...(file ? [file.id] : [])].join("/"), {
      headers: file ? { [SITE_FILE_KEY]: encodeURIComponent(file.r2Key) } : {},
    });
  /** The rows and the list of files of now, and each file compared with its checksum. */
  async function take(cardId: string, revision: string) {
    const data = await (await read(cardId, revision)).json<any>();
    const files: Record<string, string> = {};
    for (const upload of data.uploads) {
      const { id } = upload;
      const answer = await read(cardId, revision, upload);
      const text = await answer.text();
      expect(answer.headers.get(SITE_FILE_MD5)).toBe(createHash("md5").update(text).digest("hex"));
      files[id] = text;
    }
    return { data, files };
  }
  let taken: Awaited<ReturnType<typeof take>> | null = null;
  const report = (cardId: string) =>
    connection.socket.send(
      JSON.stringify({
        type: "exposures",
        plugin: "site",
        exposures: [
          {
            kind: "tunnel",
            cardId,
            hostname: host,
            service: { kind: "port", port: 81 },
            siteSocket: "/s.sock",
          },
        ],
      }),
    );
  async function answer(cardId: string, name: string, input: Input) {
    switch (name) {
      case "site.releases": {
        const config = tables().find((table) => table["cardId"] === cardId)?.["activeSite"]?.config ?? null;
        return { staging: true, current, configDigest: await jobSpecHash(config) };
      }
      case "site.release_ready":
        return { ready: input.revision };
      case "site.take":
        taken = await take(cardId, input.revision);
        return input.digest === undefined ? { left: 0 } : { digest: snapshotDigest(taken.data) };
      case "site.activate_release":
        current = input.revision;
        report(cardId);
        return { ...input, socket: "/s.sock" };
      default:
        return null;
    }
  }
  async function connect() {
    connection = await box.daemon(protocol);
    const { socket } = connection;
    let known = "";
    socket.addEventListener("message", async ({ data }) => {
      const message = JSON.parse(String(data));
      if (message.type === "grants") {
        // As the daemon: an address again when its card comes here (`connect.ts`).
        const cards = message.tables.map((table: { cardId: string }) => table.cardId).join();
        if (cards !== known && current !== null)
          for (const { cardId } of message.tables) if (cardId !== name) report(cardId);
        known = cards;
      }
      if (message.type !== "op") return;
      const { id, op, input, cardId } = message;
      got.push({ op, input });
      let reply: object;
      try {
        const given = await scripts[op]?.(input);
        reply = { ok: true, data: given === undefined ? await answer(cardId, op, input) : given };
      } catch (error) {
        reply = { ok: false, error: String(error) };
      }
      try {
        socket.send(JSON.stringify({ type: "result", id, ...reply }));
      } catch {
        // The connection is gone.
      }
    });
    const ops = ["releases", "release_ready", "activate_release", "check_shapes", "data", "take"].map(
      (each) => ({
        name: `site.${each}`,
        mode: "call",
        level: each === "releases" ? "view" : "control",
      }),
    );
    const plugin = {
      plugin: "site",
      version: "3.0.0",
      external: false,
      capability: { workload: ["site"] },
      ops,
    };
    socket.send(JSON.stringify({ type: "status", version: "3.0.0", os, plugins: [plugin] }));
    await vi.waitFor(async () => {
      const { machines } = (await (await dev("/api/plugins")).json()) as { machines: Record<string, any>[] };
      expect(JSON.stringify(machines.find(({ placeId }) => placeId === name)?.["plugins"])).toContain(
        "site.take",
      );
    });
  }
  await connect();
  return {
    id: name,
    box,
    read,
    scripts,
    got,
    connect,
    serves: (address: string) => void (host = address),
    off: () => connection.socket.close(),
    taken: () => taken!,
    /** The release that the machine shows, as after a switch whose answer kitshn did not take. */
    shows: (revision: string) => void (current = revision),
    tables,
  };
}

const ACTIVE = {
  state: true,
  kv: true,
  uploads: { enabled: true, read: "view" },
  collections: { notes: { rules: { read: "view", create: "use", update: "use", delete: "use" } } },
} as unknown as ActiveConfig;
const PAGE = "<!doctype html><title>One</title>";

/** A Site that is live at Cloudflare, with a row, a key and a file. */
async function live(name: string, active: ActiveConfig | null = ACTIVE, passkeyOnly = false) {
  await dev("/api/state");
  await reconciles();
  const host = `${name}.example.com`;
  const cardId = await made(
    "card.create",
    {
      name,
      roomId: "private",
      placeId: null,
      capabilities: { workload: { driver: "site", hostname: host } },
    },
    "cardId",
  );
  const email = `${name}@example.com`;
  if (!passkeyOnly) await wire(cardId, "everyone", "view");
  await wire(cardId, await person(email), "use");
  if (passkeyOnly)
    await inKernel((sql) => sql.exec("UPDATE wires SET needs_passkey=1 WHERE target_id=?", cardId));
  const manifestOf = (text: string, runsOn?: string[]) => ({
    key: "app",
    move: false,
    hostnames: [host],
    files: [{ path: "index.html", contentType: "text/html", sha256: shaOf(bytesOf(text)) }],
    ...(active ? { active } : {}),
    ...(runsOn ? { runsOn } : {}),
  });
  const plan = (text: string, runsOn?: string[], who: string | null = null) =>
    op("release.deploy", { cardId, manifest: manifestOf(text, runsOn) }, who) as Promise<Record<string, any>>;
  const activate = (revision: string, text: string, runsOn?: string[], who: string | null = null) =>
    op("release.activate", { cardId, revision, manifest: manifestOf(text, runsOn) }, who) as Promise<
      Record<string, any>
    >;
  /** A release at Cloudflare. */
  async function publish(text: string) {
    const planned = await plan(text);
    expect(planned, JSON.stringify(planned)).toMatchObject({ ok: true });
    const { revision } = planned["data"];
    const sent = await worker.fetch(
      new Request("http://localhost/op/release.upload", {
        method: "POST",
        headers: { "x-kitshn-input": JSON.stringify({ cardId, revision, path: "index.html" }) },
        body: text,
      }),
      DEV_ENV,
    );
    expect(await sent.json()).toMatchObject({ ok: true });
    return confirmed(revision, text);
  }
  /** The CLI asks until the address answers. */
  async function confirmed(revision: string, text: string, runsOn?: string[]) {
    await vi.waitFor(
      async () => {
        const answer = await activate(revision, text, runsOn);
        expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true, data: { state: "confirmed" } });
      },
      { timeout: 8_000, interval: 50 },
    );
    return revision;
  }
  await publish(PAGE);
  const visit = async (
    path: string,
    init: { method?: string; body?: BodyInit; login?: boolean; html?: boolean } = {},
  ) => {
    const { login = true, html = false, ...rest } = init;
    const [aud] = await inKernel((sql) =>
      sql
        .exec<{ aud: string }>(
          "SELECT json_extract(applied,'$.aud') AS aud FROM cf_objects WHERE kind='access_app' AND instr(key, ?)=1 AND json_extract(applied,'$.aud')!=''",
          `${cardId}:${host}`,
        )
        .toArray(),
    );
    const headers: Record<string, string> = {
      ...(html ? { accept: "text/html" } : {}),
      origin: `https://${host}`,
      "x-kitshn-requested": "1",
      "content-type": "application/json",
      ...(login && aud
        ? { cookie: `__Host-kitshn-login-token=${await accessToken(aud.aud, { email })}` }
        : {}),
    };
    const answer = await worker.fetch(new Request(`https://${host}/${path}`, { headers, ...rest }), v3Env);
    const text = await answer.text();
    return {
      status: answer.status,
      headers: answer.headers,
      text,
      body: text.startsWith("{") ? JSON.parse(text) : null,
    };
  };
  const note = (text: string) =>
    visit("_kitshn/data/notes", { method: "POST", body: JSON.stringify({ text }) });
  if (active?.collections) {
    expect((await note("first")).status).toBe(201);
    expect((await add(file(cardId, "meow"), "meow")).ok).toBe(true);
  }
  const notes = async () => {
    const { body, status, text } = await visit("_kitshn/data/notes");
    if (status !== 200) return text;
    return (body.rows as { data: { text: string } }[]).map(({ data }) => data.text).sort();
  };
  const place = () => inKernel((sql) => getCard(sql, cardId)?.placeId);
  return { cardId, host, email, manifestOf, plan, activate, confirmed, publish, visit, note, notes, place };
}
type Live = Awaited<ReturnType<typeof live>>;

/** The start of a move: approved, and its files staged on the machine. */
async function planned(site: Live, box: Awaited<ReturnType<typeof home>>, text = "Two") {
  box.serves(site.host);
  const answer = await site.plan(text, [box.id]);
  expect(answer, JSON.stringify(answer)).toMatchObject({
    ok: true,
    data: { state: "staging", placeId: box.id },
  });
  return answer["data"].revision as string;
}
const releases = (cardId: string) =>
  inKernel((sql) =>
    sql
      .exec<{ state: string; current: number; until: number | null }>(
        "SELECT state, current, json_extract(plan,'$.until') AS until FROM site_releases WHERE card_id=? ORDER BY revision",
        cardId,
      )
      .toArray(),
  );
const rowsIn = (cardId: string, table: string) =>
  sqlOf(cardId, (sql) => sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n);
/** A change that reaches the object past the Worker and the kernel. */
const importInto = (cardId: string) =>
  runInDurableObject(object(cardId), (instance: SiteDO) =>
    instance.importSite({ version: 1, kv: [] }).then(() => "saved", String),
  );
/** What the alarm of kitshn does about old releases, `days` from now. */
const prune = (days: number) =>
  runInDurableObject(kernel(), (instance: ProductionKitshnV3) =>
    instance.pruneReleases(Date.now() + days * 24 * 60 * 60 * 1000),
  );
const snapshot = async () => (await (await dev("/api/state")).json()) as Record<string, any>;
/** The Site works at Cloudflare as if nobody had tried to move it. */
async function goesOn(site: Live) {
  expect(await site.place()).toBe("place-edge");
  const before = (await site.notes()) as string[];
  const added = await site.note("after");
  expect(added.status, added.text).toBe(201);
  expect(await site.notes()).toEqual([...before, "after"].sort());
  // Nothing waits: no end time, no alarm for one, and nobody sees a deploy that runs.
  expect((await releases(site.cardId)).filter(({ until }) => until !== null)).toEqual([]);
  expect(
    await runInDurableObject(object(site.cardId), (_: SiteDO, { storage }) => storage.kv.get("move")),
  ).toBe(undefined);
  const { siteReleases, placements } = await snapshot();
  expect(siteReleases[site.cardId]?.state).toBe("confirmed");
  expect(placements?.[site.cardId]?.busy ?? false).toBe(false);
}

describe("a live Site that gets runsOn", () => {
  it("is on the machine with its rows and files, and its waiting call and its cron go out once", async () => {
    await inKernel(async (sql) => {
      putCard(
        sql,
        card("mv-app", { capabilities: { workload: { driver: "compose", hostname: "mv-app.example.com" } } }),
      );
      const token = { id: "st", clientId: "mv.hooks", clientSecret: "hook-secret" };
      await writeSecret(
        sql,
        await secretsKey(String(v3Env.KITSHN_STORES_KEY)),
        "site-hook-token:mv-app",
        JSON.stringify(token),
      );
    });
    let down = true;
    const seen = upstream(() => new Response("", { status: down ? 503 : 200 }));
    const target = { kind: "card", cardId: "mv-app", path: "/in" };
    const site = await live("mv-whole", {
      ...ACTIVE,
      hooks: { later: { target, delivery: "queue" } },
      crons: { tick: { schedule: "0 0 1 1 *", hook: "later" } },
    } as unknown as ActiveConfig);
    const box = await home("mv-whole-box");
    const queued = await site.visit("_kitshn/hook/later", { method: "POST", body: "{}" });
    expect(queued.status, queued.text).toBe(202);
    await runAlarm(object(site.cardId));
    expect(seen).toHaveLength(1);

    const revision = await planned(site, box);
    // Until the files are there, the Site works as before.
    box.scripts["site.take"] = (input) => (input.digest === undefined ? { left: 1 } : undefined);
    expect((await site.activate(revision, "Two", [box.id]))["data"]).toMatchObject({
      state: "staging",
      copying: 1,
    });
    expect((await site.note("while it copies")).status).toBe(201);
    // While the last rows go, reads go on and no change counts as saved.
    const during: Record<string, any> = {};
    box.scripts["site.take"] = async (input) => {
      if (input.digest === undefined) return undefined;
      during["note"] = await site.note("lost");
      during["key"] = await site.visit("_kitshn/kv/k", { method: "PUT", body: "1" });
      during["notes"] = await site.notes();
      during["file"] = await site.visit("_kitshn/uploads/one");
      return undefined;
    };
    await site.confirmed(revision, "Two", [box.id]);
    for (const refused of [during["note"], during["key"]]) {
      expect(refused.status).toBe(503);
      expect(refused.body.error.message).toContain("nothing was saved");
    }
    expect(during["notes"]).toEqual(["first", "while it copies"]);
    expect(during["file"]).toMatchObject({ status: 200, text: "meow" });

    expect(await site.place()).toBe(box.id);
    const { data, files } = box.taken();
    expect(data.rows.map((row: { data: { text: string } }) => row.data.text).sort()).toEqual([
      "first",
      "while it copies",
    ]);
    expect(files).toEqual({ one: "meow" });
    // Nothing at Cloudflare takes a change any more, also from somebody who still has the old address.
    expect(await importInto(site.cardId)).toContain("moves");

    down = false;
    const due = (table: string, column: string) =>
      sqlOf(site.cardId, (sql) => sql.exec(`UPDATE ${table} SET ${column} = 1`));
    await due("hook_deliveries", "next_retry_at");
    await runAlarm(object(site.cardId));
    await runAlarm(object(site.cardId));
    expect(seen).toHaveLength(2);
    await due("cron_state", "next_run_at");
    await runAlarm(object(site.cardId));
    await runAlarm(object(site.cardId));
    expect(seen).toHaveLength(3);
  });

  it("answers reads from the closed copy until its address goes to the machine", async () => {
    const site = await live("mv-gap");
    const box = await home("mv-gap-box");
    const revision = await planned(site, box);
    // A machine that does not say yet where the Site listens.
    box.serves("elsewhere.example.com");
    const answer = await site.activate(revision, "Two", [box.id]);
    expect(answer["data"], JSON.stringify(answer)).toMatchObject({ state: "routing" });
    expect(await site.place()).toBe(box.id);
    expect(await site.visit("")).toMatchObject({ status: 200, text: PAGE });
    expect(await site.notes()).toEqual(["first"]);
    expect(await site.note("lost")).toMatchObject({ status: 503, body: { error: { code: "closed" } } });
    // A machine that never says it: after 7 days the copy is gone, and nothing answers as if the app were empty.
    const now = Date.now();
    const kept = await runInDurableObject(kernel(), (_, { storage }) =>
      storage.transaction(async (undone) => {
        storage.sql.exec(
          "DELETE FROM plugin_kv WHERE plugin_kind='moved-sites' AND scope_key=?",
          site.cardId,
        );
        const answer = resolvePublicHost(storage.sql, site.host, now);
        undone.rollback();
        return answer;
      }),
    );
    expect(kept).toEqual({ kind: "none" });
    box.serves(site.host);
    box.off();
    await box.connect();
    await site.confirmed(revision, "Two", [box.id]);
    // From here on nothing of the old copy answers for the address.
    expect(await kernel().publicHost(site.host)).toEqual({ kind: "none" });
  });

  it("keeps a copy for 7 days for whoever controls it, and then nothing", async () => {
    const site = await live("mv-kept");
    const box = await home("mv-kept-box");
    await site.confirmed(await planned(site, box), "Two", [box.id]);
    const old = { cardId: site.cardId, beforeMove: true };
    const kept = await op("site.export", old);
    expect(kept.data).toMatchObject({ rows: [{ data: { text: "first" } }], uploads: [{ id: "one" }] });
    expect((await op("site.upload_read", { ...old, id: "one" })).data).toMatchObject({
      base64: btoa("meow"),
    });
    expect((await op("site.export", { cardId: site.cardId })).error?.message).toContain("runs on a machine");
    expect((await op("site.export", old, site.email)).ok).toBe(false);
    const purge = (days: number) =>
      runInDurableObject(kernel(), (instance: ProductionKitshnV3) =>
        instance.purgeDeletedSites(Date.now() + days * 24 * 60 * 60 * 1000),
      );
    await purge(6.9);
    expect(await objects(site.cardId)).toHaveLength(1);
    await purge(7.1);
    expect(await objects(site.cardId)).toEqual([]);
    for (const table of ["rows", "kv", "uploads"]) expect(await rowsIn(site.cardId, table)).toBe(0);
    expect((await op("site.export", old)).error?.message).toContain("keeps no data");
    // The object still queues for the machine.
    expect(await rowsIn(site.cardId, "cron_state")).toBe(0);
  });

  it("loses its copy at Cloudflare at once when somebody deletes it", async () => {
    const site = await live("mv-gone");
    const box = await home("mv-gone-box");
    const moved = await planned(site, box);
    await site.confirmed(moved, "Two", [box.id]);
    // The files of a release for the machine never lie in the bucket, so the clean-up cannot take one that it needs.
    const stored = async () =>
      (await v3Env.BUCKET!.list({ prefix: `site-releases/${site.cardId}/` })).objects.map(({ key }) => key);
    expect(await stored()).toHaveLength(1);
    expect((await stored())[0]).not.toContain(moved);
    const deleted = await op("card.delete", { cardId: site.cardId });
    expect(deleted, JSON.stringify(deleted)).toMatchObject({ ok: true });
    await runAlarm(kernel() as never);
    expect(await objects(site.cardId)).toEqual([]);
    expect(await rowsIn(site.cardId, "rows")).toBe(0);
    // It asks once a day at most, also now that the card is gone.
    await runInDurableObject(object(site.cardId), async (instance: SiteDO, { storage }) => {
      await instance.settleMove();
      const { askAt } = storage.kv.get<{ askAt: number }>("move")!;
      expect(askAt - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
      // The alarm of the handover comes once more, and then that of the next day.
      await storage.deleteAlarm();
      await instance.alarm();
      expect(await storage.getAlarm()).toBe(askAt);
    });
    expect(await stored()).toEqual([]);
    // Undo brings it back on its machine, and the next release goes there.
    const undone = await op("change.undo", { changeId: deleted.data!["changeId"] });
    expect(undone, JSON.stringify(undone)).toMatchObject({ ok: true });
    expect(await site.place()).toBe(box.id);
    const next = await planned(site, box, "Three");
    await site.confirmed(next, "Three", [box.id]);
    expect(await stored()).toEqual([]);
  });

  it("gives its data to no machine that another release named before", async () => {
    const site = await live("mv-two");
    const first = await home("mv-two-first");
    const second = await home("mv-two-second");
    const old = await planned(site, first);
    expect((await first.read(site.cardId, old)).status).toBe(200);
    await site.confirmed(await planned(site, second, "Three"), "Three", [second.id]);
    expect((await first.read(site.cardId, old)).status).toBe(403);
    expect((await site.activate(old, "Two", [first.id]))["ok"]).toBe(false);
  });

  it("moves a Site without data too", async () => {
    const site = await live("mv-plain", null);
    const box = await home("mv-plain-box");
    await site.confirmed(await planned(site, box), "Two", [box.id]);
    expect(await site.place()).toBe(box.id);
  });
});

describe("a machine that somebody else controls", () => {
  const NO = "You can't give more access than you have. An owner can make this change.";
  async function shared(name: string) {
    const site = await live(name, null);
    const box = await home(name + "-box");
    box.serves(site.host);
    const deployer = `${name}-deployer@example.com`;
    const who = await person(deployer);
    await wire(site.cardId, who, "control", ["*"]);
    await wire(box.id, who, "control", ["card.set_place"]);
    const neighbour = await person(`${name}-neighbour@example.com`);
    const joins = () => wire(box.id, neighbour, "control");
    const plan = () => site.plan("Two", [box.id], deployer);
    return { site, box, deployer, joins, plan };
  }
  it("takes no Site from somebody who does not hold all of it, and hears so before any file goes out", async () => {
    const { site, box, joins, plan } = await shared("mv-shared");
    await joins();
    const refused = await plan();
    expect(refused["error"]?.message, JSON.stringify(refused)).toBe(NO);
    expect(await releases(site.cardId)).toHaveLength(1);
    // An owner holds it.
    await site.confirmed(await planned(site, box), "Two", [box.id]);
    expect(await site.place()).toBe(box.id);
  });
  it("takes none either when somebody gets control of it in the middle", async () => {
    const { site, box, deployer, joins, plan } = await shared("mv-later");
    const staged = await plan();
    expect(staged, JSON.stringify(staged)).toMatchObject({ ok: true, data: { state: "staging" } });
    expect((await box.read(site.cardId, staged["data"].revision)).status).toBe(200);
    await joins();
    // It hands out nothing more either.
    expect((await box.read(site.cardId, staged["data"].revision)).status).toBe(403);
    const answer = await site.activate(staged["data"].revision, "Two", [box.id], deployer);
    expect(answer["ok"], JSON.stringify(answer)).toBe(false);
    expect(await site.place()).toBe("place-edge");
    // The machine never heard that it should take over.
    expect(box.got.map((each) => each.op)).not.toContain("site.activate_release");
  });
  it("asks nobody who holds too little of it themselves", async () => {
    const { site, box, deployer, joins, plan } = await shared("mv-weak");
    const weak = await person("mv-weak-approver@example.com");
    await wire(site.cardId, weak, "control", ["release.deploy", "site.configure"]);
    await wire(box.id, weak, "control", ["card.set_place"]);
    await inKernel((sql) =>
      sql.exec(
        "UPDATE wires SET asks=? WHERE who=(SELECT id FROM members WHERE external_id=?)",
        weak,
        deployer,
      ),
    );
    await joins();
    const answer = await plan();
    expect(answer["askId"], JSON.stringify(answer)).toBeUndefined();
    expect(answer["error"]?.message).toContain("do not have all of the access that you want to give");
  });
  it("takes one that an owner approved for somebody who holds less", async () => {
    const { site, box, deployer, joins, plan } = await shared("mv-approved");
    const { viewer } = await snapshot();
    // The share of the deployer asks an owner for everything.
    await inKernel((sql) =>
      sql.exec(
        "UPDATE wires SET ops=NULL, asks=? WHERE who=(SELECT id FROM members WHERE external_id=?)",
        viewer,
        deployer,
      ),
    );
    await joins();
    const asked = await plan();
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
    const once = { duration: "once", targetScope: "card", opScope: "op" };
    await op("ask.answer", { askId: asked["askId"], answer: "approve", ...once });
    const start = await plan();
    expect(start, JSON.stringify(start)).toMatchObject({ ok: true, data: { state: "staging" } });
    await vi.waitFor(
      async () => {
        const { revision } = start["data"];
        const answer = await site.activate(revision, "Two", [box.id], deployer);
        expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true, data: { state: "confirmed" } });
      },
      { timeout: 8_000, interval: 50 },
    );
    expect(await site.place()).toBe(box.id);
  });
});

describe("a move that does not finish", () => {
  it("goes on at Cloudflare when the machine is off, says no, or gives another digest, and moves on the next try", async () => {
    const site = await live("mv-fails");
    const box = await home("mv-fails-box");
    const revision = await planned(site, box);
    const tries: Record<string, [string, Script]> = {
      "off before the last rows": [
        "site.take",
        () => {
          box.off();
        },
      ],
      "off during the last rows": [
        "site.take",
        ({ digest }) => {
          if (digest) box.off();
        },
      ],
      "a failed copy": [
        "site.take",
        ({ digest }) => {
          if (digest) throw new Error("no space left");
        },
      ],
      "another digest": ["site.take", ({ digest }) => (digest ? { digest: "0".repeat(64) } : undefined)],
      "off after the last rows": [
        "site.activate_release",
        () => {
          box.off();
        },
      ],
      "a failed switch": [
        "site.activate_release",
        () => {
          throw new Error("no socket");
        },
      ],
    };
    let count = 0;
    for (const [why, [name, script]] of Object.entries(tries)) {
      box.scripts[name] = script;
      const answer = await site.activate(revision, "Two", [box.id]);
      expect(answer["ok"], `${why}: ${JSON.stringify(answer)}`).toBe(false);
      box.scripts[name] = undefined;
      expect(await site.place(), why).toBe("place-edge");
      const added = await site.note(`try ${++count}`);
      expect(added.status, `${why}: ${added.text}`).toBe(201);
      if (why.startsWith("off")) await box.connect();
    }
    await goesOn(site);
    // The same command again: no new request, and the rows since then go along.
    expect((await site.plan("Two", [box.id]))["data"].revision).toBe(revision);
    await site.confirmed(revision, "Two", [box.id]);
    expect(box.taken().data.rows).toHaveLength(8);
  });

  it("can release without runsOn after it, and then move with the next release", async () => {
    const site = await live("mv-after");
    const box = await home("mv-after-box");
    const first = await planned(site, box);
    box.scripts["site.activate_release"] = () => {
      box.shows(first);
      throw new Error("the answer got lost");
    };
    expect((await site.activate(first, "Two", [box.id]))["ok"]).toBe(false);
    box.scripts["site.activate_release"] = undefined;
    box.got.length = 0;
    await site.publish("Three");
    // A release at Cloudflare has nothing to ask there.
    expect(box.got).toEqual([]);
    expect((await site.visit("")).text).toBe("Three");
    await goesOn(site);
    const second = await planned(site, box, "Four");
    expect(second).not.toBe(first);
    // The machine still shows the release that failed. The bundle of the next one names it as the one before.
    const bundle = { cardId: site.cardId, revision: second, key: "k".repeat(43) };
    const session = await op("release.bundle", { ...bundle, manifest: site.manifestOf("Four", [box.id]) });
    expect(session, JSON.stringify(session)).toMatchObject({ ok: true, data: { machine: box.id } });
    await site.confirmed(second, "Four", [box.id]);
    expect((await site.activate(first, "Two", [box.id]))["ok"]).toBe(false);
  });

  it("starts again after a day, also for an owner who needs no approval", async () => {
    const site = await live("mv-day");
    const box = await home("mv-day-box");
    const first = await planned(site, box);
    box.scripts["site.activate_release"] = () => {
      throw new Error("no socket");
    };
    await site.activate(first, "Two", [box.id]);
    box.scripts["site.activate_release"] = undefined;
    // A revision starts with its time.
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString().replaceAll(/[^0-9]/g, "");
    const old = `${twoDaysAgo}-${first.slice(18)}`;
    await inKernel((sql) => sql.exec("UPDATE site_releases SET revision=? WHERE revision=?", old, first));
    expect((await site.activate(old, "Two", [box.id]))["ok"]).toBe(false);
    const again = await site.plan("Two", [box.id]);
    expect(again["data"], JSON.stringify(again)).toMatchObject({ state: "staging" });
    expect(again["data"].revision).not.toBe(old);
    // Nobody goes on with this one, so it ends too.
    const ended = () =>
      inKernel((sql) =>
        sql
          .exec("SELECT revision FROM site_releases WHERE json_extract(plan,'$.cancelled')='ended'")
          .toArray()
          .map(({ revision }) => revision),
      );
    expect(await ended()).not.toContain(old);
    expect((await snapshot())["siteReleases"][site.cardId].state).toBe("staging");
    await prune(1.1);
    expect(await ended()).toEqual(expect.arrayContaining([old, again["data"].revision]));
    await goesOn(site);
  });

  it("opens again by itself after kitshn restarted in the middle, once kitshn says so", async () => {
    const site = await live("mv-restart");
    const box = await home("mv-restart-box");
    const revision = await planned(site, box);
    let held!: () => void;
    const holds = new Promise<void>((resolve) => (held = resolve));
    box.scripts["site.take"] = async ({ digest }) => {
      // No other work of kitshn wakes it in time.
      if (!digest) {
        await runInDurableObject(kernel(), (_, { storage }) => storage.setAlarm(Date.now() + 60 * 60 * 1000));
        return undefined;
      }
      held();
      return new Promise(() => {});
    };
    const lost = site.activate(revision, "Two", [box.id]).catch(() => null);
    await holds;
    expect((await site.note("lost")).status).toBe(503);
    const [{ until } = { until: 0 }] = (await releases(site.cardId)).filter((each) => each.until !== null);
    const alarm = await runInDurableObject(kernel(), (_, { storage }) => storage.getAlarm());
    expect(alarm).toBeLessThanOrEqual(until!);
    await runInDurableObject(kernel(), (_, state) => state.abort("restart")).catch(() => {});
    await lost;
    await reconciles();
    // The time is not over, so nobody opens it.
    const settle = () => runInDurableObject(object(site.cardId), (instance: SiteDO) => instance.settleMove());
    await settle();
    expect((await site.note("lost")).status).toBe(503);

    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now + HANDOVER_MS + 5_000);
    // It cannot ask: its end time alone does not open it.
    await runInDurableObject(object(site.cardId), async (instance: SiteDO) => {
      const inner = instance as unknown as { resolver(): unknown };
      const real = inner.resolver;
      inner.resolver = () => ({ siteOwner: () => Promise.reject(new Error("kitshn is away")) });
      await instance.alarm();
      inner.resolver = real;
    });
    expect(await importInto(site.cardId)).toContain("moves");
    await settle();
    clock.mockRestore();
    await goesOn(site);

    box.scripts["site.take"] = undefined;
    box.off();
    await box.connect();
    await site.confirmed(revision, "Two", [box.id]);
  });

  it("does not switch when its time is over, or when kitshn gave the Site back meanwhile", async () => {
    const site = await live("mv-late");
    const box = await home("mv-late-box");
    const revision = await planned(site, box);
    box.scripts["site.activate_release"] = async () => {
      await inKernel((sql) =>
        sql.exec("UPDATE site_releases SET plan=json_set(plan,'$.until',1) WHERE revision=?", revision),
      );
      await runInDurableObject(object(site.cardId), (instance: SiteDO) => instance.settleMove());
      expect((await site.note("saved")).status).toBe(201);
      return undefined;
    };
    expect((await site.activate(revision, "Two", [box.id]))["ok"]).toBe(false);
    box.scripts["site.activate_release"] = undefined;
    expect(await site.notes()).toEqual(["first", "saved"]);
    await goesOn(site);
  });

  it("does not switch after a change of the card, a pause or a second release", async () => {
    const site = await live("mv-changes");
    const box = await home("mv-changes-box");
    const changes: Record<string, () => Promise<unknown>> = {
      pause: () => setPause("pause"),
      settings: () => op("site.configure", { cardId: site.cardId, active: { ...ACTIVE, live: true } }),
      "a second release": () => site.activate("20260101000000000-" + "a".repeat(22), "Two", [box.id]),
    };
    for (const [why, change] of Object.entries(changes)) {
      const revision = await planned(site, box, why);
      box.scripts["site.activate_release"] = async () => void (await change());
      const answer = await site.activate(revision, why, [box.id]);
      if (why === "a second release") {
        // It has to wait, and the first one goes on.
        expect(answer["ok"], JSON.stringify(answer)).toBe(true);
        expect(await site.place()).toBe(box.id);
        continue;
      }
      expect(answer["ok"], why).toBe(false);
      await setPause("off");
      box.scripts["site.activate_release"] = undefined;
      await goesOn(site);
      if (why === "settings") await op("site.configure", { cardId: site.cardId, active: ACTIVE });
    }
  });
});

it("gives nothing to the machine of a move that another release overtook", async () => {
  const site = await live("review-stale");
  const box = await home("review-stale-box");
  const old = await planned(site, box);
  await site.publish("Replacement");
  expect((await site.note("new private data")).status).toBe(201);
  expect((await site.activate(old, "Two", [box.id]))["ok"]).toBe(false);
  const read = await box.read(site.cardId, old);
  if (read.ok)
    expect((await read.json<any>()).rows.map((r: any) => r.data.text)).not.toContain("new private data");
  expect(read.status).toBe(403);
});

it("ends a move by itself when kitshn stops before the app hears of it", async () => {
  const site = await live("review-deadline");
  const box = await home("review-deadline-box");
  const revision = await planned(site, box);
  await inKernel((sql) =>
    sql.exec(
      "UPDATE site_releases SET state='activating',plan=json_set(plan,'$.until',1) WHERE revision=?",
      revision,
    ),
  );
  await runAlarm(kernel() as never);
  await runAlarm(object(site.cardId));
  expect((await snapshot())["placements"]?.[site.cardId]?.busy ?? false).toBe(false);
  await goesOn(site);
});

it("shows the same closed copy after a second release on the machine", async () => {
  const site = await live("review-gap");
  const box = await home("review-gap-box");
  const revision = await planned(site, box);
  box.serves("elsewhere.example.com");
  expect((await site.activate(revision, "Two", [box.id]))["data"]).toMatchObject({ state: "routing" });
  expect(await site.visit("")).toMatchObject({ status: 200, text: PAGE });
  const next = await site.plan("Three", [box.id]);
  expect(next["ok"]).toBe(true);
  expect((await site.activate(next["data"].revision, "Three", [box.id]))["data"]).toMatchObject({
    state: "routing",
  });
  expect(await site.visit("")).toMatchObject({ status: 200, text: PAGE });
  expect(await site.notes()).toEqual(["first"]);
});

it("never answers as an empty app when the clean-up stops half way", async () => {
  const site = await live("review-partial");
  const box = await home("review-partial-box");
  const revision = await planned(site, box);
  box.serves("elsewhere.example.com");
  expect((await site.activate(revision, "Two", [box.id]))["data"]).toMatchObject({ state: "routing" });
  await inKernel((sql) =>
    sql.exec(
      "UPDATE plugin_kv SET blob=CAST('1' AS BLOB) WHERE plugin_kind='moved-sites' AND scope_key=?",
      site.cardId,
    ),
  );
  // Simulate failure after the SiteDO delete and before R2 finishes.
  await runInDurableObject(object(site.cardId), (instance: SiteDO) => instance.dropCopy());
  const answer = await site.visit("_kitshn/data/notes");
  expect(answer.status, answer.text).not.toBe(200);
  expect((await site.visit("")).text).not.toBe(PAGE);
});

it("asks nothing about a move for a Site at Cloudflare", async () => {
  const site = await live("review-cost", null);
  const queries = await inKernel((sql) => {
    let checks = 0;
    const db = new Proxy(sql, {
      get(target, prop) {
        if (prop === "exec")
          return (query: string, ...args: SqlStorageValue[]) => {
            if (args.includes("moved-sites")) checks++;
            return target.exec(query, ...args);
          };
        return Reflect.get(target, prop, target);
      },
    });
    expect(resolvePublicHost(db, site.host, Date.now()).kind).toBe("public-site");
    return checks;
  });
  expect(queries).toBe(0);
});

it("finds an upload whose answer got lost when the app closes for a move", async () => {
  const site = await live("review-finish");
  await runInDurableObject(object(site.cardId), (instance: SiteDO) => {
    const proto = Object.getPrototypeOf(instance) as SiteDO;
    const finish = proto.finishFile;
    proto.finishFile = async function (file, max) {
      proto.finishFile = finish;
      await finish.call(this, file, max);
      await instance.holdChanges(site.cardId, Date.now() + HANDOVER_MS);
      throw new Error("lost reply");
    };
  });
  const answer = await add(file(site.cardId, "woof", { id: "two" }), "woof");
  const read = await op("site.upload_read", { cardId: site.cardId, id: "two" });
  expect(read.data, JSON.stringify({ answer, read })).toMatchObject({ base64: btoa("woof") });
  expect(answer.error?.message ?? "").not.toContain("nothing was saved");
});

it("goes on with all other work when nobody can read the note of a moved Site, and deletes nothing of it", async () => {
  const broken = await live("mv-note");
  const other = await live("mv-note-other");
  const box = await home("mv-note-box");
  const revision = await planned(broken, box);
  // The address never goes to the machine, so readers still come to Cloudflare.
  box.serves("elsewhere.example.com");
  expect((await broken.activate(revision, "Two", [box.id]))["data"]).toMatchObject({ state: "routing" });
  const second = await home("mv-note-second");
  await other.confirmed(await planned(other, second), "Two", [second.id]);
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  for (const note of ["no JSON", "null", "{}", '{"until":"1","shows":null}', '{"until":1}']) {
    await inKernel((sql) =>
      sql.exec(
        "UPDATE plugin_kv SET blob=CAST(? AS BLOB) WHERE plugin_kind='moved-sites' AND scope_key=?",
        note,
        broken.cardId,
      ),
    );
    said.mockClear();
    await runAlarm(kernel() as never);
    expect(await runInDurableObject(kernel(), (_, { storage }) => storage.getAlarm()), note).not.toBeNull();
    expect(said.mock.calls.flat().join(), note).toContain("Invalid note of a moved site");
    expect((await broken.visit("")).text, note).not.toBe(PAGE);
    expect((await op("site.export", { cardId: broken.cardId, beforeMove: true })).ok, note).toBe(false);
  }
  await runInDurableObject(kernel(), (instance: ProductionKitshnV3) =>
    instance.purgeDeletedSites(Date.now() + 8 * 24 * 60 * 60 * 1000),
  );
  expect(await objects(other.cardId)).toEqual([]);
  expect(await objects(broken.cardId)).toHaveLength(1);
  expect(await rowsIn(broken.cardId, "rows")).toBe(1);
});

it("reads no copy past its end, also while a safety copy keeps it", async () => {
  const site = await live("review-kept");
  const box = await home("review-kept-box");
  const moved = await planned(site, box);
  await site.confirmed(moved, "Two", [box.id]);
  const { keepSite } = await import("../src/v3/kernel/site-retention.ts");
  await inKernel((sql) => {
    keepSite(sql, site.cardId, moved, "safety-copy");
    sql.exec(
      "UPDATE plugin_kv SET blob=CAST('1' AS BLOB) WHERE plugin_kind='moved-sites' AND scope_key=?",
      site.cardId,
    );
  });
  await runInDurableObject(kernel(), (instance: ProductionKitshnV3) =>
    instance.purgeDeletedSites(Date.now()),
  );
  expect((await op("site.export", { cardId: site.cardId, beforeMove: true })).ok).toBe(false);
});

it("does its other work and wakes again when the end of a move cannot be written", async () => {
  const site = await live("rev-alarm");
  const box = await home("rev-alarm-box");
  const rev = await planned(site, box);
  await inKernel((sql) =>
    sql.exec(
      "UPDATE site_releases SET state='activating',plan=json_set(plan,'$.until',1) WHERE revision=?",
      rev,
    ),
  );
  const result = await runInDurableObject(kernel(), async (instance: ProductionKitshnV3, { storage }) => {
    const inner = instance as unknown as { runActionSchedules(now: number): Promise<void> };
    const schedules = vi.spyOn(inner, "runActionSchedules");
    storage.sql.exec(`CREATE TRIGGER simulate_failed_end BEFORE UPDATE OF plan ON site_releases
      WHEN json_extract(OLD.plan,'$.until')=1 AND json_extract(NEW.plan,'$.until') IS NULL
      BEGIN SELECT RAISE(ABORT,'handover update failed'); END`);
    try {
      await storage.deleteAlarm();
      await instance.alarm();
      return { runs: schedules.mock.calls.length, armed: (await storage.getAlarm()) !== null };
    } finally {
      schedules.mockRestore();
      storage.sql.exec("DROP TRIGGER simulate_failed_end");
      await storage.setAlarm(Date.now() + 60000);
    }
  });
  await runAlarm(kernel() as never);
  await goesOn(site);
  expect(result).toEqual({ runs: 1, armed: true });
});

it("ends the earliest move first, and keeps a nearer alarm", async () => {
  const site = await live("rev-multi");
  const box = await home("rev-multi-box");
  const a = await planned(site, box);
  const b = await planned(site, box, "Three");
  const { nextHandover } = await import("../src/v3/kernel/release.ts");
  const second = Date.now() + 50000;
  await inKernel((sql) => {
    for (const [revision, until] of [
      [a, 1],
      [b, second],
    ] as const)
      sql.exec(
        "UPDATE site_releases SET state='activating',plan=json_set(plan,'$.until',?) WHERE revision=?",
        until,
        revision,
      );
    expect(nextHandover(sql)).toBe(1);
  });
  await runAlarm(kernel() as never);
  expect(await inKernel(nextHandover)).toBe(second);
  await runInDurableObject(kernel(), async (instance: ProductionKitshnV3, { storage }) => {
    expect(await storage.getAlarm()).toBeLessThanOrEqual(second);
    const inner = instance as unknown as { scheduleAlarm(at: number): Promise<void> };
    const earlier = Date.now() + 10000;
    await inner.scheduleAlarm(earlier);
    expect(await storage.getAlarm()).toBeLessThanOrEqual(earlier);
  });
  await inKernel((sql) =>
    sql.exec("UPDATE site_releases SET plan=json_set(plan,'$.until',1) WHERE revision=?", b),
  );
  await runAlarm(kernel() as never);
  expect(await inKernel(nextHandover)).toBeNull();
});

it("writes the key of a stored file once, whatever is sent again", async () => {
  const site = await live("rev-keys");
  const { cardId, host, email } = site;
  const aud = await inKernel(
    (sql) =>
      sql
        .exec<{ aud: string }>(
          "SELECT json_extract(applied,'$.aud') AS aud FROM cf_objects WHERE kind='access_app' AND instr(key, ?)=1 AND json_extract(applied,'$.aud')!=''",
          cardId + ":" + host,
        )
        .toArray()[0]!.aud,
  );
  const handle = await site.visit("_kitshn/recovery/prepare", {
    method: "POST",
    body: JSON.stringify({ action: "upload", name: "" }),
  });
  const send = async (body: string, again = false) =>
    worker.fetch(
      new Request("https://" + host + "/_kitshn/" + (again ? "recovery/upload" : "uploads"), {
        method: "POST",
        body,
        headers: {
          cookie: "__Host-kitshn-login-token=" + (await accessToken(aud, { email })),
          origin: "https://" + host,
          "x-kitshn-requested": "1",
          "content-length": String(body.length),
          "content-type": "text/plain",
          ...(again ? { "x-kitshn-request-id": handle.body.id } : {}),
        },
      }),
      v3Env,
    );
  expect((await send("abcd")).status).toBe(201);
  expect((await send("abcd")).status).toBe(201);
  expect((await send("abcd", true)).status).toBe(201);
  const keys = await objects(cardId);
  expect(keys.length).toBe(4);
  expect((await send("abcd", true)).status).toBe(200);
  expect((await send("zzzz", true)).status).toBe(409);
  expect((await add(file(cardId, "woof"), "woof")).ok).toBe(true);
  expect((await op("site.import", { cardId, snapshot: { version: 1, rows: [], kv: [] } })).ok).toBe(true);
  expect(await objects(cardId)).toEqual(keys);
  expect((await op("site.upload_read", { cardId, id: "one" })).data).toMatchObject({ base64: btoa("meow") });
});

it("knows of no old copy in another account", async () => {
  const { copyOf, returnInto } = await import("./copy.ts");
  const { movedCopy } = await import("../src/v3/kernel/site-retention.ts");
  const site = await live("rev-copy");
  const box = await home("rev-copy-box");
  await site.confirmed(await planned(site, box), "Two", [box.id]);
  const bytes = await inKernel((sql) => copyOf(sql, Date.now()));
  for (const account of ["account-one", "account-two"]) {
    const present = await runInDurableObject(object(crypto.randomUUID()), async (_, { storage }) => {
      await storage.deleteAll();
      await returnInto(storage, bytes, account, Date.now());
      return movedCopy(storage.sql, site.cardId) !== null;
    });
    expect(present, account).toBe(account === "account-one");
  }
});

it("stays read-only at Cloudflare until the new address answers", async () => {
  const site = await live("rev-wait");
  const box = await home("rev-wait-box");
  const rev = await planned(site, box);
  box.serves("elsewhere.example.com");
  expect((await site.activate(rev, "Two", [box.id]))["data"].state).toBe("routing");
  expect(await site.place()).toBe(box.id);
  expect((await site.note("after answer")).status).toBe(503);
});

it("reads the old copy also when the Site has no features any more", async () => {
  const site = await live("rev-disabled");
  const box = await home("rev-disabled-box");
  await site.confirmed(await planned(site, box), "Two", [box.id]);
  const old = { cardId: site.cardId, beforeMove: true };
  expect((await op("site.export", old)).ok).toBe(true);
  const answer = await op("site.configure", { cardId: site.cardId, active: {} });
  expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
  const result = await op("site.export", old);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
});

describe("one call that fails between kitshn and the app", () => {
  /**
   * The next call of `name` to this Site fails: before it arrives, or only its answer gets lost. The Sites of earlier
   * tests live on, and one that moved asks by itself again when its time ends.
   */
  function failsOnce(cardId: string, name: string, arrives: boolean) {
    const id = object(cardId).id.toString();
    const proto = SiteDO.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const real = proto[name]!;
    const happened = { yet: false };
    const spy = vi.spyOn(proto, name).mockImplementation(async function (this: SiteDO, ...args) {
      if ((this as unknown as { ctx: DurableObjectState }).ctx.id.toString() !== id)
        return real.apply(this, args);
      spy.mockRestore();
      happened.yet = true;
      if (arrives) await real.apply(this, args);
      throw new Error("Network connection lost.");
    });
    return happened;
  }
  const CALLS = [
    "dataSize",
    "holdChanges",
    "checkShapes",
    "syncSettings",
    "closeSockets",
    "exportMove",
    "getUpload",
  ];
  it.each(CALLS.flatMap((name) => [[name, false] as const, [name, true] as const]))(
    "ends with one owner of all rows: %s, arrived: %s",
    async (name, arrives) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const id = `mv-call-${name.toLowerCase()}-${arrives ? "after" : "before"}`;
      const site = await live(id);
      const box = await home(`${id}-box`);
      box.serves(site.host);
      // The release changes the shape of the rows, so kitshn checks them at Cloudflare.
      const notes = { ...ACTIVE.collections!["notes"], shape: { fields: { text: { type: "string" } } } };
      const active = { ...ACTIVE, collections: { notes } };
      const configured = await op("site.configure", { cardId: site.cardId, active });
      expect(configured, JSON.stringify(configured)).toMatchObject({ ok: true });
      const fault = failsOnce(site.cardId, name, arrives);
      let revision = "";
      let confirmed = false;
      const saved = ["first"];
      for (let tries = 0; tries < 60 && !confirmed; tries++) {
        const plan = revision ? null : await site.plan("Two", [box.id]);
        if (plan && !plan["ok"]) continue;
        revision ||= plan!["data"].revision;
        const answer = await site.activate(revision, "Two", [box.id]);
        confirmed = answer["data"]?.state === "confirmed";
        if (confirmed) break;
        if ((await site.place()) === "place-edge") {
          // Whoever reads "saved" finds it on the machine later.
          const text = `try ${tries}`;
          const added = await site.note(text);
          expect(added.status, added.text).toBe(201);
          saved.push(text);
        } else expect(await importInto(site.cardId)).toContain("moves");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect([confirmed, fault.yet]).toEqual([true, true]);
      expect(await site.place()).toBe(box.id);
      const rows = box.taken().data.rows as { data: { text: string } }[];
      expect(rows.map(({ data }) => data.text).sort()).toEqual(saved.sort());
      expect(box.taken().files).toEqual({ one: "meow" });
    },
  );

  it("stays closed when the word to open gets lost, and asks at its end time", async () => {
    const site = await live("mv-word");
    const box = await home("mv-word-box");
    const revision = await planned(site, box);
    box.scripts["site.activate_release"] = () => {
      throw new Error("no socket");
    };
    failsOnce(site.cardId, "settleMove", false);
    expect((await site.activate(revision, "Two", [box.id]))["ok"]).toBe(false);
    expect((await site.note("lost")).status).toBe(503);
    const askAt = await runInDurableObject(object(site.cardId), (_: SiteDO, { storage }) =>
      storage.getAlarm(),
    );
    expect(askAt).toBeLessThanOrEqual(Date.now() + HANDOVER_MS);
    const clock = vi.spyOn(Date, "now").mockReturnValue(askAt! + 1);
    await runInDurableObject(object(site.cardId), (instance: SiteDO) => instance.alarm());
    clock.mockRestore();
    await goesOn(site);
  });

  it("deletes the old copy with the next alarm when the first try fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const site = await live("mv-drop");
    const box = await home("mv-drop-box");
    await site.confirmed(await planned(site, box), "Two", [box.id]);
    const purge = () =>
      runInDurableObject(kernel(), (instance: ProductionKitshnV3) =>
        instance.purgeDeletedSites(Date.now() + 8 * 24 * 60 * 60 * 1000),
      );
    const app = vi
      .spyOn(SiteDO.prototype, "dropCopy")
      .mockRejectedValue(new Error("Network connection lost."));
    await purge();
    app.mockRestore();
    expect(await rowsIn(site.cardId, "rows")).toBe(1);
    const files = vi.spyOn(r2(), "delete").mockRejectedValue(new Error("R2 is away"));
    await purge();
    files.mockRestore();
    expect(await objects(site.cardId)).toHaveLength(1);
    await purge();
    expect(await objects(site.cardId)).toEqual([]);
  });
});

describe("the request of a move", () => {
  it("names the machine, what leaves Cloudflare and that kitshn cannot move it back", async () => {
    const site = await live("mv-asks");
    const box = await home("mv-asks-box");
    box.serves(site.host);
    const deployer = "mv-deployer@example.com";
    const who = await person(deployer);
    const { viewer } = await snapshot();
    const ask = async (target: string) =>
      op("wire.set", {
        wireId: null,
        targetKind: "card",
        targetId: target,
        who,
        level: "control",
        ops: null,
        needsPasskey: false,
        asks: viewer,
        endsAt: null,
      });
    await ask(site.cardId);
    // Without a share of the machine nobody is asked.
    expect(await site.plan("Two", [box.id], deployer)).toMatchObject({
      ok: false,
      error: { code: "refused" },
    });
    await ask(box.id);
    const asked = await site.plan("Two", [box.id], deployer);
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, askId: expect.any(String) });
    const view = (await (await dev(`/api/asks/${asked["askId"]}`)).json()) as { text: string };
    const said = JSON.stringify(view);
    for (const part of [
      `to the machine ${box.id}`,
      "Its keys, rows and files leave Cloudflare",
      "takes no change and says that nothing was saved",
      "Until the new address answers, the app can stay read-only",
      "deletes what a failed move left, usually after a day, once it is connected",
      "for 7 days",
      "Nobody can read it after that, and kitshn deletes it then, or at once with the card",
      "kitshn cannot move the app back",
    ])
      expect(said).toContain(part);
    expect(view.text).toContain("to a machine");
    expect(said).not.toContain("Only files change");
    await op("ask.answer", {
      askId: asked["askId"],
      answer: "approve",
      duration: "once",
      targetScope: "card",
      opScope: "op",
    });
    const start = await site.plan("Two", [box.id], deployer);
    expect(start, JSON.stringify(start)).toMatchObject({ ok: true, data: { placeId: box.id } });
    const { revision } = start["data"];
    // Only its machine reads the data, and only while the approval holds.
    const other = await home("mv-asks-other");
    expect((await other.read(site.cardId, revision)).status).toBe(403);
    expect((await box.read(site.cardId, revision)).status).toBe(200);
    const [stored] = (await (await box.read(site.cardId, revision)).json<any>()).uploads;
    expect(await (await box.read(site.cardId, revision, stored)).text()).toBe("meow");
    // The same ID can name another file since the machine got its list.
    for (const other of [
      { ...stored, id: "nothing" },
      { ...stored, r2Key: `${stored.r2Key}x` },
    ])
      expect((await box.read(site.cardId, revision, other)).status).toBe(404);
    await made(
      "wire.set",
      {
        wireId: null,
        targetKind: "card",
        targetId: site.cardId,
        who,
        level: "view",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      },
      "wireId",
    );
    await inKernel((sql) => sql.exec("DELETE FROM wires WHERE who=? AND level='control'", who));
    expect((await box.read(site.cardId, revision)).status).toBe(403);
    await prune(1.1);
    await goesOn(site);
  });

  it("is not made for a Site that cannot move, and says what to do", async () => {
    const site = await live("mv-no");
    const box = await home("mv-no-box");
    const why = async (runsOn = [box.id]) => (await site.plan("Two", runsOn))["error"]?.message;
    const old = await home("mv-no-old", "4.18.0");
    expect(await why([old.id])).toContain("gets its update of kitshn first");
    const none = await home("mv-no-tunnel".replace("tunnel", "no-tunnel"));
    expect(await why([none.id])).toContain("has no tunnel yet");
    const windows = await home("mv-no-windows", V3_PROTOCOL, "win32 x64");
    expect(await why([windows.id])).toBe(
      "A Site runs at Cloudflare or on a Mac or Linux machine, and mv-no-windows runs Windows. Choose another place for it.",
    );
    expect(await why([windows.id, none.id])).toContain("has no tunnel yet");
    const other = await machine("mv-no-off");
    await inKernel((sql) => addMemberEdge(sql, DEPLOY_SET_ID, other.id));
    expect(await why([other.id])).toContain("No machine of its runsOn is connected");

    const share = await wire(site.cardId, "all:signed-in", "view");
    expect(await why()).toContain("Anyone who signs in");
    expect(await op("wire.delete", { wireId: share })).toMatchObject({ ok: true });

    const handler = async (subject: unknown, runOn: string[]) =>
      made(
        "subscriptions.create",
        { on: "site.uploaded", where: { subject }, runOn, handler: { kind: "command", run: "true" } },
        "subscriptionId",
      );
    for (const [subject, runOn, refused] of [
      [site.cardId, [old.id], true],
      [{ room: "private" }, [old.id], true],
      // One machine would get the upload, and only the other has its bytes.
      [{ room: "private" }, [old.id, box.id], true],
      // After the move it would start nothing, also on the new machine.
      [{ room: "private" }, [box.id], true],
    ] as const) {
      const id = await handler(subject, [...runOn]);
      const said = await why();
      if (refused) expect(said).toContain("handler of its new files");
      expect(await op("subscriptions.delete", { subscriptionId: id })).toMatchObject({ ok: true });
    }
    await handler(site.cardId, [box.id]);

    // A recipe that names no feature keeps those of the map, and their queries.
    const queries = { q: { sql: "WITH n AS (SELECT 1 AS a) SELECT a FROM n", read: "view" } };
    const configure = (active: object) => op("site.configure", { cardId: site.cardId, active });
    expect(await configure({ ...ACTIVE, queries })).toMatchObject({ ok: true });
    const files = [{ path: "index.html", contentType: "text/html", sha256: shaOf(bytesOf("Two")) }];
    const plain = { key: "app", move: false, hostnames: [site.host], files, runsOn: [box.id] };
    const without = await op("release.deploy", { cardId: site.cardId, manifest: plain });
    expect(without.error?.message, JSON.stringify(without)).toContain("uses WITH");
    expect(await configure(ACTIVE)).toMatchObject({ ok: true });

    await runInDurableObject(object(site.cardId), (_: SiteDO, { storage }) => {
      for (let i = 0; i < 9; i++)
        storage.sql.exec(
          "INSERT INTO kv (scope, key, value_json, version, updated_at) VALUES ('shared', ?, ?, 1, 1)",
          `big-${i}`,
          JSON.stringify("x".repeat(1_900_000)),
        );
    });
    expect(await why()).toMatch(/Its rows and keys have 17(\.\d+)? MB, and a move takes at most 16\.8 MB/);
    await sqlOf(site.cardId, (sql) => sql.exec("DELETE FROM kv"));
    expect(await why()).toBeUndefined();
  });
});

it("costs a Site that never moves nothing", async () => {
  const site = await live("mv-never");
  await runInDurableObject(object(site.cardId), async (instance: SiteDO, { storage }) => {
    await instance.settleMove();
    await instance.alarm();
    expect(storage.kv.get("move")).toBeUndefined();
    expect(await storage.getAlarm()).toBeNull();
  });
});

it("says that a private Site moves to whom only a passkey lets in, and to nobody else", async () => {
  const site = await live("rev-passkey", null, true);
  const box = await home("rev-passkey-box");
  const page = async (login: boolean) => {
    const answer = await site.visit("", { login, html: true });
    return [answer.status, answer.headers.get("x-kitshn-page"), answer.headers.get("location")];
  };
  expect(await page(true)).toEqual([302, null, "/_kitshn/login/passkey?next=%2F"]);
  const rev = await planned(site, box);
  box.serves("elsewhere.example.com");
  expect((await site.activate(rev, "Two", [box.id]))["data"].state).toBe("routing");
  expect(await page(true)).toEqual([403, "closed", null]);
  expect(await page(false)).toEqual([403, "private", null]);
});
