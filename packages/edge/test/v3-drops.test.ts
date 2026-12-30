import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { dropKey } from "../src/v3/kernel/drops.ts";
import { beforeEach, describe, expect, it } from "vitest";
import { putCard, putMember, putMeta, putWire } from "../src/v3/db/store.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { connectText, fingerprintOf, newMachineKey, signText } from "@kitshn/core/machine";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts, devEnv } from "./access.ts";
import { card } from "../src/v3/db/testkit.ts";

/** The `/connect/drops` routes of a machine, through the production Worker. */

const v3Env = env as unknown as V3Env;
const DEV_ENV = devEnv(v3Env);
const HOST = "kit.example.com";

beforeEach(() => stubAccessCerts());

type OpBody = {
  ok: boolean;
  data?: Record<string, unknown>;
  askId?: string;
  error?: { code: string; message: string };
};

const dev = (path: string, init: RequestInit = {}) =>
  worker.fetch(new Request(`http://localhost${path}`, init), DEV_ENV);

async function op(name: string, input: unknown): Promise<OpBody> {
  const response = await dev(`/op/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return (await response.json()) as OpBody;
}

async function made(name: string, input: unknown, field: string): Promise<string> {
  const answer = await op(name, input);
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  return String(answer.data?.[field]);
}

const person = (email: string) =>
  made(
    "member.set",
    { memberId: null, name: email.split("@")[0], kind: "leaf", verifier: "person", externalId: email },
    "memberId",
  );

const wire = (cardId: string, who: string, ops: string[] | null = null) =>
  made(
    "wire.set",
    {
      wireId: null,
      targetKind: "card",
      targetId: cardId,
      who,
      level: "use",
      ops,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    },
    "wireId",
  );

const kernel = () => v3Env.KITSHN.getByName("kitshn");
const inDb = <R>(body: (sql: SqlStorage) => R) =>
  runInDurableObject(kernel(), (_, state) => body(state.storage.sql));

const sha = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** A machine with a key and the Access service token `<id>.access`, as a join leaves it. */
async function machine(id: string) {
  await dev("/api/state");
  const key = await newMachineKey();
  const fingerprint = await fingerprintOf(key.x);
  await inDb((sql) => {
    putCard(
      sql,
      card(id, {
        capabilities: {
          place: {
            machine: { clientId: `${id}.access`, key: { kind: "public", publicKey: key.x, fingerprint } },
          },
        },
      }),
    );
    putMember(sql, { id, kind: "leaf", verifier: "place", externalId: id, body: { name: id } });
  });
  /** A request of this machine's service token. */
  const send = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cf-access-jwt-assertion", await accessToken("connect-aud", { common_name: `${id}.access` }));
    return worker.fetch(new Request(`https://${HOST}${path}`, { ...init, headers }), v3Env);
  };
  return { id, key, send };
}

/** A file that somebody queued before `kitshn send --offline` went, as it lies in SQLite and in R2. */
async function queued(placeId: string, filename: string, bytes: Uint8Array, sender = "ana"): Promise<string> {
  const id = crypto.randomUUID();
  await v3Env.BUCKET!.put(dropKey(placeId, id), bytes);
  const digest = await sha(bytes);
  await inDb((sql) =>
    sql.exec(
      `INSERT INTO offline_drops (id, place_id, filename, size, sha256, sender, state, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ready', ?, ?)`,
      id,
      placeId,
      filename,
      bytes.byteLength,
      digest,
      sender,
      Date.now(),
      Date.now() + 3_600_000,
    ),
  );
  return id;
}

const objects = async (placeId: string) =>
  (await v3Env.BUCKET!.list({ prefix: `_drops/${placeId}/` })).objects.map((object) => object.key);
const rows = (placeId: string) =>
  inDb((sql) => sql.exec("SELECT id, state FROM offline_drops WHERE place_id = ?", placeId).toArray());

const bytesOf = (text: string) => new TextEncoder().encode(text);

describe("/connect/drops", () => {
  it("lets a machine list, download and ack only its own drops", async () => {
    const a = await machine("drop-a");
    const b = await machine("drop-b");
    const bytes = bytesOf("for machine a");
    const dropId = await queued(a.id, "notes (1).txt", bytes);

    const listed = (await (await a.send("/connect/drops")).json()) as { drops: Record<string, unknown>[] };
    expect(listed.drops).toEqual([
      {
        id: dropId,
        filename: "notes (1).txt",
        size: bytes.byteLength,
        sha256: await sha(bytes),
        sender: "ana",
        createdAt: expect.any(Number),
        expiresAt: expect.any(Number),
      },
    ]);
    expect((await (await b.send("/connect/drops")).json()) as unknown).toEqual({ drops: [] });

    const download = await a.send(`/connect/drops/${dropId}`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''notes%20(1).txt");
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(download.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);

    // Machine B neither downloads nor deletes it; a person never reaches the route.
    expect((await b.send(`/connect/drops/${dropId}`)).status).toBe(404);
    expect((await b.send(`/connect/drops/${dropId}`, { method: "DELETE" })).status).toBe(200);
    const asPerson = await worker.fetch(
      new Request(`https://${HOST}/connect/drops`, {
        headers: {
          "cf-access-jwt-assertion": await accessToken("admin-aud", { email: "owner@example.com" }),
        },
      }),
      v3Env,
    );
    expect(asPerson.status).toBeGreaterThanOrEqual(400);
    expect(await objects(a.id)).toHaveLength(1);
    expect(await rows(a.id)).toHaveLength(1);

    const acked = await a.send(`/connect/drops/${dropId}`, { method: "DELETE" });
    expect([acked.status, await acked.json()]).toEqual([200, { ok: true }]);
    expect(await objects(a.id)).toEqual([]);
    expect(await rows(a.id)).toEqual([]);
    expect((await a.send(`/connect/drops/${dropId}`, { method: "DELETE" })).status).toBe(200);
    expect((await a.send(`/connect/drops/${dropId}`)).status).toBe(404);
  });

  it("sweeps expired drops and the drops of a deleted machine with the alarm", async () => {
    const box = await machine("drop-sweep");
    const gone = await machine("drop-gone");
    await queued(box.id, "old.txt", bytesOf("old"));
    await queued(gone.id, "lost.txt", bytesOf("lost"));
    await inDb((sql) => sql.exec("DELETE FROM cards WHERE id = ?", gone.id));
    await runInDurableObject(kernel(), async (object) => {
      await (object as unknown as { sweepDrops(now: number): Promise<void> }).sweepDrops(
        Date.now() + 2 * 3_600_000,
      );
    });
    expect(await objects(box.id)).toEqual([]);
    expect(await rows(box.id)).toEqual([]);
    expect(await objects(gone.id)).toEqual([]);
    expect(await rows(gone.id)).toEqual([]);
  });
});
