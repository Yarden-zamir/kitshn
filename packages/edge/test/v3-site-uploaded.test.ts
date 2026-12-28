import { runInDurableObject } from "cloudflare:test";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import type { ActiveConfig, SiteUpload } from "@kitshn/core/active-site";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import { putCard } from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import {
  fileLease,
  serveDeliveryFile,
  type FileAnswer,
  type FileKernel,
  type FileSources,
} from "../src/v3/delivery-file.ts";
import { EventEngine } from "../src/v3/kernel/pubsub.ts";
import { SITE_CLOSED } from "../src/v3/shared/site-closed.ts";
import type { SiteDO } from "../src/v3/site/do.ts";
import { nextSubmission, type SiteSubmission } from "../src/v3/site/submissions.ts";
import worker from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts } from "./access.ts";
import { runAlarm } from "./alarm.ts";
import { machine } from "./machine.ts";
import { dev, kernel, made, op, person, setPause, v3Env, wire } from "./worker.ts";

/** `site.uploaded`: from an upload on a page through the queue of the page to the file on a machine. */

beforeEach(() => stubAccessCerts());
afterEach(() => vi.restoreAllMocks());

const UPLOADS = { uploads: { enabled: true } } as ActiveConfig;
const site = (cardId: string) => v3Env.SITE_DO!.getByName(cardId) as unknown as DurableObjectStub<SiteDO>;

/** A page of a Room, where `ana` may upload. */
async function page(name: string, active: ActiveConfig = UPLOADS, roomId: string = PRIVATE_ROOM_ID) {
  await dev("/api/state");
  const host = `${name}.example.com`;
  const cardId = await made(
    "card.create",
    { name: "site", roomId, placeId: null, capabilities: { workload: { driver: "site", hostname: host } } },
    "cardId",
  );
  const ana = `ana-${name}@example.com`;
  await wire(cardId, await person(ana), "control");
  await made("site.configure", { cardId, active }, "changeId");
  const aud = `aud-${host}`;
  await runInDurableObject(kernel(), (_, state) => {
    state.storage.sql.exec(
      "INSERT OR IGNORE INTO cf_objects (kind, key, desired, applied) VALUES ('access_app', ?, NULL, ?)",
      `host-app:${host}`,
      JSON.stringify({ id: `app-${host}`, aud }),
    );
  });
  const call = async (path: string, method: string, body?: BodyInit, extra: Record<string, string> = {}) =>
    worker.fetch(
      new Request(`https://${host}/_kitshn/${path}`, {
        method,
        headers: {
          cookie: `__Host-kitshn-login-token=${await accessToken(aud, { email: ana })}`,
          origin: `https://${host}`,
          "x-kitshn-requested": "1",
          ...extra,
        },
        ...(body === undefined ? {} : { body }),
      }),
      v3Env,
    );
  const upload = async (text: string, filename = "scan.pdf", path = "uploads", extra = {}) => {
    const response = await call(path, "POST", new TextEncoder().encode(text), {
      "content-type": "application/pdf",
      "content-length": String(text.length),
      "x-kitshn-filename": filename,
      ...extra,
    });
    return { status: response.status, id: ((await response.json()) as { id: string }).id };
  };
  return { host, cardId, call, upload, publish: () => runAlarm(site(cardId)) };
}

const outbox = (cardId: string) =>
  runInDurableObject(site(cardId), (_: SiteDO, state) =>
    state.storage.sql
      .exec<{ event: string }>("SELECT event FROM site_outbox ORDER BY position")
      .toArray()
      .map(({ event }) => JSON.parse(event) as SiteSubmission),
  );

const command = (subject: unknown, runOn: unknown, extra: object = {}) => ({
  on: "site.uploaded",
  where: { subject },
  runOn,
  handler: { kind: "command", run: 'mv "$KITSHN_FILE" ~/in' },
  ...extra,
});

async function subscribe(spec: object, email: string | null = null) {
  return made("subscriptions.create", spec, "subscriptionId", email);
}

interface Claimed {
  readonly deliveryId: string;
  readonly attempt: number;
  readonly event: { readonly data: Record<string, unknown> };
}
type Machine = Awaited<ReturnType<typeof machine>>;
const claim = async (box: Machine) =>
  (await box.op("deliveries.claim", { pinnedRecipes: true })).data?.["delivery"] as Claimed | null;
const filePath = ({ deliveryId, attempt }: Pick<Claimed, "deliveryId" | "attempt">) =>
  `/connect/deliveries/${deliveryId}/${attempt}/file`;
const download = async (box: Machine, lease: Pick<Claimed, "deliveryId" | "attempt">) => {
  const response = await box.send(filePath(lease));
  return { status: response.status, text: await response.text(), headers: response.headers };
};
const complete = (box: Machine, { deliveryId, attempt }: Claimed, outcome: object) =>
  box.op("deliveries.complete", { deliveryId, attempt, outcome });
const byName = (one: unknown, two: unknown) => String(one).localeCompare(String(two));
const deliveries = async (subscriptionId: string, email: string | null = null) =>
  (await op("deliveries.list", { subscriptionId }, email)).data?.["deliveries"] as {
    readonly id: string;
    readonly state: string;
    readonly error: string | null;
    readonly event: { readonly data: Record<string, unknown> };
    readonly executions: readonly { readonly state: string }[];
  }[];

/** The states in the database, with what a list would hide. */
const stored = (subscriptionId: string) =>
  runInDurableObject(kernel(), (_, state) =>
    state.storage.sql
      .exec<{ state: string }>("SELECT state FROM deliveries WHERE subscription_id = ?", subscriptionId)
      .toArray()
      .map((row) => row.state),
  );

describe("the event of an upload", () => {
  it("comes once for each finished upload, also when the reply of the upload was lost", async () => {
    const { cardId, call, upload, publish } = await page("up-once");
    const prepared = await call("recovery/prepare", "POST", JSON.stringify({ action: "upload", name: "" }), {
      "content-type": "application/json",
    });
    const again = { "x-kitshn-request-id": ((await prepared.json()) as { id: string }).id };
    const box = await machine("up-once-box");
    const daemon = await box.daemon(V3_PROTOCOL);
    const all = await subscribe(command(cardId, box.id));
    const pictures = await subscribe({
      ...command(cardId, box.id),
      where: { subject: cardId, match: { contentType: "image/png" } },
    });
    const first = await upload("one", "../a b.pdf");
    const second = await upload("two!", "b.pdf", "recovery/upload", again);
    expect(await upload("two!", "b.pdf", "recovery/upload", again)).toMatchObject({ id: second.id });
    expect((await upload("", "empty.pdf", "uploads", { "content-length": "3" })).status).toBe(400);
    await publish();
    expect(await outbox(cardId)).toEqual([]);
    const contentType = "application/pdf";
    const seen = (await deliveries(all)).map(({ event }) => event.data);
    expect(seen).toHaveLength(2);
    expect(seen).toEqual(
      expect.arrayContaining([
        { uploadId: first.id, filename: "a b.pdf", contentType, sizeBytes: 3 },
        { uploadId: second.id, filename: "b.pdf", contentType, sizeBytes: 4 },
      ]),
    );
    expect(await deliveries(pictures)).toEqual([]);
    daemon.socket.close(1000);
  });

  it("is recorded with the upload in one transaction, at the cost of one row", async () => {
    const id = "up-atomic";
    const record = (name: string, bytes = 1) => ({
      id: name,
      r2Key: `files/${id}/_uploads/${name}/a.pdf`,
      filename: "a.pdf",
      contentType: "application/pdf",
      sizeBytes: bytes,
      createdBy: null,
      createdAt: 1,
    });
    await runInDurableObject(site(id), async (instance: SiteDO, state) => {
      const { storage } = state;
      const exec = storage.sql.exec.bind(storage.sql);
      const set = storage.setAlarm.bind(storage);
      const alarm = vi.spyOn(storage, "setAlarm").mockImplementation(() => set(Date.now() + 60_000));
      let fail = true;
      let rows = 0;
      const spy = vi.spyOn(storage.sql, "exec").mockImplementation((query, ...params) => {
        if (fail && query.startsWith("INSERT INTO site_outbox")) throw new Error("outbox unavailable");
        const cursor = exec(query, ...params);
        if (query.includes("site_outbox")) rows += cursor.rowsWritten;
        return cursor;
      });
      await expect(instance.recordUpload(record("lost"))).rejects.toThrow("outbox unavailable");
      expect(await instance.getUpload("lost")).toBeNull();
      expect(await instance.recordUpload(record("big", 100), 10)).toBe("quota");
      expect(await storage.getAlarm()).toBeNull();
      fail = false;
      const before = Date.now();
      expect(await instance.recordUpload(record("one"))).toBe("ok");
      expect(rows).toBe(1);
      expect(await storage.getAlarm()).not.toBeNull();
      const [entry] = exec<{ event: string }>("SELECT event FROM site_outbox").toArray();
      const event = JSON.parse(entry!.event) as SiteSubmission;
      expect(event).toEqual({
        id: expect.any(String),
        time: expect.any(Number),
        siteId: id,
        cause: null,
        upload: { uploadId: "one", filename: "a.pdf", contentType: "application/pdf", sizeBytes: 1 },
      });
      // The time of the end, not of the start of a long upload.
      expect(event.time).toBeGreaterThanOrEqual(before);
      exec("DELETE FROM site_outbox");
      await instance.importSite({ version: 1, kv: [], rows: [], uploads: [] } as never);
      expect(nextSubmission(storage.sql)).toBeNull();
      spy.mockRestore();
      alarm.mockRestore();
    });
  });
});

describe("the file of a run", () => {
  it("goes to the machine that holds the attempt, in original bytes for each one, and to nobody else", async () => {
    const { cardId, upload, publish } = await page("up-file");
    const box = await machine("up-file-box");
    const other = await machine("up-file-other");
    const daemons = [await box.daemon(V3_PROTOCOL), await other.daemon(V3_PROTOCOL)];
    await subscribe(command(cardId, [box.id, other.id]));
    await upload("first", "a.pdf");
    await upload("other", "b.pdf");
    await publish();
    const one = (await claim(box))!;
    const two = (await claim(box))!;
    expect([one, two].map(({ event }) => event.data["filename"]).toSorted(byName)).toEqual([
      "a.pdf",
      "b.pdf",
    ]);
    const text = (lease: Claimed) => (lease.event.data["filename"] === "a.pdf" ? "first" : "other");
    const got = await download(box, one);
    expect(got).toMatchObject({ status: 200, text: text(one) });
    expect(Object.fromEntries(got.headers)).toEqual({
      "cache-control": "no-store",
      "content-length": "5",
      "content-type": "application/octet-stream",
      "x-content-type-options": "nosniff",
    });
    expect(await download(box, two)).toMatchObject({ status: 200, text: text(two) });

    expect((await download(other, one)).status).toBe(409);
    expect((await download(box, { ...one, attempt: 2 })).status).toBe(409);
    const anyone = await worker.fetch(new Request(`https://kit.example.com${filePath(one)}`), v3Env);
    expect(anyone.status).toBe(401);
    const owner = await worker.fetch(
      new Request(`https://kit.example.com${filePath(one)}`, {
        headers: {
          "cf-access-jwt-assertion": await accessToken("admin-aud", { email: "owner@example.com" }),
        },
      }),
      v3Env,
    );
    expect(owner.status).toBe(403);
    expect((await box.send(filePath(one), { method: "DELETE" })).status).toBe(405);

    await complete(box, one, { _tag: "retry" });
    expect((await download(box, one)).status).toBe(409);
    await runInDurableObject(kernel(), (_, state) => {
      state.storage.sql.exec("UPDATE deliveries SET next_at = 1 WHERE id = ?", one.deliveryId);
    });
    const again = (await claim(box))!;
    expect(again).toMatchObject({ deliveryId: one.deliveryId, attempt: 2 });
    expect((await download(box, one)).status).toBe(409);
    expect(await download(box, again)).toMatchObject({ status: 200, text: text(one) });
    await complete(box, again, { _tag: "ack" });
    expect((await download(box, again)).status).toBe(409);
    for (const { socket } of daemons) socket.close(1000);
  });

  it("goes to no subscriber who lost the page after the upload", async () => {
    const { cardId, upload, publish } = await page("up-lost");
    const box = await machine("up-lost-box");
    const daemon = await box.daemon(V3_PROTOCOL);
    const bob = "bob-up-lost@example.com";
    const who = await person(bob);
    const right = await wire(cardId, who, "use");
    await wire(box.id, who, "control", ["events.run"]);
    const sub = await subscribe(command(cardId, box.id), bob);
    await upload("first");
    await upload("second");
    await publish();
    const lease = (await claim(box))!;
    expect((await download(box, lease)).status).toBe(200);
    expect(await deliveries(sub, bob)).toHaveLength(2);
    expect((await op("wire.delete", { wireId: right })).ok).toBe(true);
    const refused = await download(box, lease);
    expect(refused.status).toBe(403);
    expect(refused.text).not.toContain("scan.pdf");
    expect(
      (await box.op("deliveries.heartbeat", { deliveryId: lease.deliveryId, attempt: lease.attempt })).data,
    ).toMatchObject({ status: "canceled" });
    // The one that waited never starts, and the names are gone for the subscriber too.
    expect(await claim(box)).toBeNull();
    expect(await deliveries(sub, bob)).toEqual([]);
    expect((await deliveries(sub)).map(({ state }) => state)).toEqual(["dead", "dead"]);
    daemon.socket.close(1000);
  });

  it("goes to no subscriber with `use` once only `control` reads the uploads", async () => {
    const { cardId, upload, publish } = await page("up-closing");
    const box = await machine("up-closing-box");
    const daemon = await box.daemon(V3_PROTOCOL);
    const bob = "bob-up-closing@example.com";
    const who = await person(bob);
    await wire(cardId, who, "use");
    await wire(box.id, who, "control", ["events.run"]);
    const sub = await subscribe(command(cardId, box.id, { concurrency: { mode: "queue", limit: 1 } }), bob);
    await upload("first");
    await upload("second");
    await publish();
    const lease = (await claim(box))!;
    await made(
      "site.configure",
      { cardId, active: { uploads: { enabled: true, read: "control" } } },
      "changeId",
    );
    expect((await download(box, lease)).status).toBe(403);
    expect(
      (await box.op("deliveries.heartbeat", { deliveryId: lease.deliveryId, attempt: lease.attempt })).data,
    ).toMatchObject({ status: "canceled" });
    expect(await claim(box)).toBeNull();
    expect(await stored(sub)).toEqual(["dead", "dead"]);
    daemon.socket.close(1000);
  });

  it("waits while the page goes back in time, and drops nothing", async () => {
    const { cardId, upload, publish } = await page("up-back");
    const box = await machine("up-back-box");
    const daemon = await box.daemon(V3_PROTOCOL);
    const sub = await subscribe(command(cardId, box.id));
    await upload("back");
    await publish();
    const lease = (await claim(box))!;
    const goingBack = (on: boolean) =>
      runInDurableObject(kernel(), (instance) => {
        const { goBacks } = instance as unknown as { goBacks: { closed(id: string): boolean } };
        if (on) vi.spyOn(goBacks, "closed").mockImplementation((id) => id === cardId);
        else vi.mocked(goBacks.closed).mockRestore();
      });
    await goingBack(true);
    expect((await download(box, lease)).status).toBe(503);
    expect(await stored(sub)).toEqual(["leased"]);
    await goingBack(false);
    expect(await download(box, lease)).toMatchObject({ status: 200, text: "back" });
    daemon.socket.close(1000);
  });

  it("is asked for once more right before the first byte", async () => {
    const answers: FileAnswer[] = [
      { kind: "file", siteId: "s", uploadId: "u" },
      { kind: "refused", reason: "The subscriber lacks it." },
    ];
    let canceled = false;
    const body = new ReadableStream({ cancel: () => void (canceled = true) });
    const response = await serveDeliveryFile(
      new Request("https://kit.example.com/connect/deliveries/d/1/file"),
      { deliveryId: "d", attempt: 1 },
      async () => ({ verifier: "token", externalId: "box.access" }) as never,
      { deliveryFile: async () => answers.shift()!, dropDeliveryFile: async () => ({ kind: "dropped" }) },
      {
        upload: async () => ({ r2Key: "k", sizeBytes: 3 }) as never,
        bucket: { get: async () => ({ size: 3, body }) } as never,
      },
    );
    expect([response.status, await response.text(), canceled]).toEqual([
      403,
      "The subscriber lacks it.",
      true,
    ]);
  });

  it("ends the run as dropped only when the page itself has no such upload", async () => {
    const { cardId, call, upload, publish } = await page("up-gone");
    const box = await machine("up-gone-box");
    const daemon = await box.daemon(V3_PROTOCOL);
    const sub = await subscribe(command(cardId, box.id, { retry: { maxAttempts: 1 } }));
    const file = await upload("first");
    await publish();
    const lease = (await claim(box))!;
    // The page still has it: a storage that fails or lost the bytes, a page that is closed or silent and a Pause are
    // no end of the run.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const stored = async () => ({ r2Key: "k", sizeBytes: 5 }) as SiteUpload;
    const faulty: Partial<FileSources>[] = [
      { bucket: { get: async () => Promise.reject(new Error("scan.pdf unavailable")) } },
      { bucket: { get: async () => null } } as never,
      { bucket: { get: async () => ({ size: 4, body: new Response("firs").body }) } } as never,
      { upload: async () => Promise.reject(new Error(SITE_CLOSED)) },
      { upload: async () => Promise.reject(new Error("The page does not answer.")) },
    ];
    for (const fault of faulty) {
      const response = await serveDeliveryFile(
        new Request(`https://kit.example.com${filePath(lease)}`),
        lease,
        async () => ({ verifier: "token", externalId: `${box.id}.access` }) as never,
        kernel() as unknown as FileKernel,
        { upload: stored, bucket: v3Env.BUCKET!, ...fault },
      );
      expect(response.status).toBe(503);
    }
    expect(JSON.stringify(logged.mock.calls)).not.toContain("scan.pdf");
    logged.mockRestore();
    await setPause("pause");
    expect((await download(box, lease)).status).toBe(503);
    await setPause("off");
    expect((await deliveries(sub))[0]!.state).toBe("leased");

    const ended = vi.spyOn(EventEngine.prototype, "takeEnded");
    expect((await call(`uploads/${file.id}`, "DELETE")).status).toBe(204);
    expect((await download(box, lease)).status).toBe(410);
    expect(await deliveries(sub)).toMatchObject([
      {
        state: "dropped",
        error: "The upload was deleted before the handler started.",
        executions: [{ state: "canceled" }],
      },
    ]);
    expect(
      (await box.op("deliveries.heartbeat", { deliveryId: lease.deliveryId, attempt: lease.attempt })).data,
    ).toMatchObject({ status: "fenced" });
    expect(ended.mock.results.flatMap(({ value }) => value as unknown[])).toEqual([]);

    // Without its bytes a run fails as every other run does, and its subscriber hears of it.
    const second = await upload("second");
    await publish();
    const failing = (await claim(box))!;
    await v3Env.BUCKET!.delete(`files/${cardId}/_uploads/${second.id}/scan.pdf`);
    expect((await download(box, failing)).status).toBe(503);
    await complete(box, failing, { _tag: "retry" });
    expect(ended.mock.results.flatMap(({ value }) => value as unknown[])).toMatchObject([
      { deliveryId: failing.deliveryId, state: "failed" },
    ]);
    daemon.socket.close(1000);
  });

  it("waits for a machine whose version takes the file, and says so", async () => {
    const { cardId, upload, publish } = await page("up-old");
    const old = await machine("up-old-a");
    const next = await machine("up-old-b");
    // The last one that would leave a pre-release where `prerelease: false` asks for a normal one.
    const oldDaemon = await old.daemon("4.24.0");
    const sub = await subscribe(command(cardId, [old.id, next.id]));
    await upload("first");
    await publish();
    expect(await claim(old)).toBeNull();
    const [waits] = await deliveries(sub);
    expect(waits).toMatchObject({ state: "pending", error: expect.stringContaining("too old") });
    // The first machine is online and comes first, but it does not count.
    const nextDaemon = await next.daemon(V3_PROTOCOL);
    expect(await deliveries(sub)).toMatchObject([{ state: "pending", error: null }]);
    const lease = await claim(next);
    expect(await download(next, lease!)).toMatchObject({ status: 200, text: "first" });
    oldDaemon.socket.close(1000);
    nextDaemon.socket.close(1000);
  });

  it("waits for each file while every machine is offline, says so, and comes oldest first", async () => {
    const { cardId, upload, publish } = await page("up-offline");
    const box = await machine("up-offline-a");
    const sub = await subscribe(command(cardId, box.id));
    const skips = await subscribe(command(cardId, box.id, { catchUp: false }));
    await upload("first", "first.pdf");
    await publish();
    await upload("second", "second.pdf");
    await publish();
    const waits = { state: "pending", error: expect.stringContaining("every machine is offline") };
    expect(await deliveries(sub)).toMatchObject([waits, waits]);
    expect(await stored(skips)).toEqual([]);
    const daemon = await box.daemon(V3_PROTOCOL);
    expect((await deliveries(sub)).map(({ error }) => error)).toEqual([null, null]);
    for (const text of ["first", "second"]) {
      const lease = await claim(box);
      expect(await download(box, lease!)).toMatchObject({ status: 200, text });
      await complete(box, lease!, { _tag: "ack" });
    }
    daemon.socket.close(1000);
  });

  it("names one attempt in its path and nothing else", () => {
    expect(fileLease("/connect/deliveries/d-1/12/file")).toEqual({ deliveryId: "d-1", attempt: 12 });
    for (const path of [
      "/connect/deliveries",
      "/d/0/file",
      "/d/1",
      "/d/1/file/x",
      "/../1/file",
      "/a%2Fb/1/file",
    ])
      expect(fileLease(path.startsWith("/connect") ? path : `/connect/deliveries${path}`), path).toBeNull();
  });
});

describe("who hears of an upload", () => {
  it("refuses a page that can never send the event, and takes a Room", async () => {
    const box = await machine("up-refuse-box");
    const refusal = async (spec: object, email: string | null = null) =>
      (await op("subscriptions.create", spec, email)).error?.message;
    const plain = await page("up-refuse-plain", { state: true });
    expect(await refusal(command(plain.cardId, box.id))).toContain("takes no uploads");
    await runInDurableObject(kernel(), (_, state) => {
      putCard(
        state.storage.sql,
        card("up-on-machine", {
          placeId: box.id,
          name: "On a machine",
          capabilities: { workload: { driver: "site" }, data: UPLOADS },
        }),
      );
    });
    // A page on a machine keeps its files there, so only a handler on that machine can get them.
    const other = await machine("up-refuse-other");
    expect(await refusal(command("up-on-machine", other.id))).toContain("Set runOn to that machine");
    await subscribe(command("up-on-machine", [other.id, box.id]));
    const closed = await page("up-refuse-control", {
      uploads: { enabled: true, read: "control" },
    } as ActiveConfig);
    const eve = "eve-up@example.com";
    const who = await person(eve);
    await wire(closed.cardId, who, "use");
    await wire(box.id, who, "control", ["events.run"]);
    expect(await refusal(command(closed.cardId, box.id), eve)).toContain("Only control reads the uploads");
    await wire(closed.cardId, who, "control", ["event:site.uploaded"]);
    await subscribe(command(closed.cardId, box.id), eve);
    await subscribe(command({ room: PRIVATE_ROOM_ID }, box.id));
  });

  it("decides for the page of each event, also through a Room", async () => {
    const roomId = await made("room.create", { name: "Up", icon: "home", parentRoomId: null }, "roomId");
    const open = await page("up-room-open", UPLOADS, roomId);
    const closed = await page(
      "up-room-closed",
      { uploads: { enabled: true, read: "control" } } as ActiveConfig,
      roomId,
    );
    const box = await machine("up-room-box");
    const daemon = await box.daemon(V3_PROTOCOL);
    const bob = "bob-up-room@example.com";
    const who = await person(bob);
    await made(
      "wire.set",
      {
        wireId: null,
        targetKind: "room",
        targetId: roomId,
        who,
        level: "use",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      },
      "wireId",
    );
    await wire(box.id, who, "control", ["events.run"]);
    const sub = await subscribe(command({ room: roomId }, box.id), bob);
    const mine = await subscribe(command({ room: roomId }, box.id));
    await open.upload("open", "open.pdf");
    await closed.upload("closed", "closed.pdf");
    await open.publish();
    await closed.publish();
    const names = async (id: string, email: string | null) =>
      (await deliveries(id, email)).map(({ event }) => event.data["filename"]).toSorted(byName);
    expect(await names(sub, bob)).toEqual(["open.pdf"]);
    expect(await names(mine, null)).toEqual(["closed.pdf", "open.pdf"]);
    // The list would hide the other one. It must not exist at all.
    expect(await stored(sub)).toEqual(["pending"]);

    // The page closes its uploads: no name and no file from then on.
    await made(
      "site.configure",
      { cardId: open.cardId, active: { uploads: { enabled: true, read: "control" } } },
      "changeId",
    );
    expect(await names(sub, bob)).toEqual([]);
    // What the list hides is unknown to the ops on one delivery too.
    const deliveryId = (await deliveries(sub))[0]!.id;
    for (const name of ["deliveries.cancel", "deliveries.replay"])
      expect((await op(name, { deliveryId }, bob)).error, name).toMatchObject({ code: "not-found" });
    expect(await stored(sub)).toEqual(["pending"]);
    await made(
      "site.configure",
      { cardId: open.cardId, active: { uploads: { enabled: true, read: "view" } } },
      "changeId",
    );
    expect((await op("deliveries.cancel", { deliveryId }, bob)).error).toBeUndefined();
    expect((await op("deliveries.replay", { deliveryId }, bob)).error).toBeUndefined();
    daemon.socket.close(1000);
  });
});
