import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { MAX_PENDING_DROP_BYTES, MAX_PENDING_DROPS } from "kitshn/beam";
import { beforeEach, describe, expect, it } from "vitest";
import { putCard, putMember, putMeta, putWire } from "../src/v3/db/store.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { connectText, fingerprintOf, newMachineKey, signText } from "@kitshn/core/machine";
import { V3_PROTOCOL } from "../../daemon/src/v3/protocol.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts, devEnv } from "./access.ts";
import { card } from "../src/v3/db/testkit.ts";

/** `files.drop_offline` and the `/connect/drops` routes of a machine, through the production Worker. */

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

/** `files.drop_offline` with `bytes` as the body, as the owner or as a person with an Access token. */
async function drop(
  input: { cardId: string; filename: string; size?: number; sha256?: string; ttlSeconds?: number },
  bytes: Uint8Array,
  email: string | null = null,
) {
  const json = { size: bytes.byteLength, sha256: await sha(bytes), ...input };
  const headers: Record<string, string> = {
    "content-type": "application/octet-stream",
    "content-length": String(bytes.byteLength),
    "x-kitshn-input": JSON.stringify(json),
  };
  if (email !== null) headers["cf-access-jwt-assertion"] = await accessToken("admin-aud", { email });
  const origin = email === null ? "http://localhost" : `https://${HOST}`;
  const response = await worker.fetch(
    new Request(`${origin}/op/files.drop_offline`, { method: "POST", headers, body: bytes }),
    email === null ? DEV_ENV : v3Env,
  );
  return { status: response.status, body: (await response.json()) as OpBody };
}

const objects = async (placeId: string) =>
  (await v3Env.BUCKET!.list({ prefix: `_drops/${placeId}/` })).objects.map((object) => object.key);
const rows = (placeId: string) =>
  inDb((sql) => sql.exec("SELECT id, state FROM offline_drops WHERE place_id = ?", placeId).toArray());

const bytesOf = (text: string) => new TextEncoder().encode(text);

describe("files.drop_offline", () => {
  it("splits beam.send from drop_offline: a beam-only Wire never reaches R2", async () => {
    const box = await machine("drop-split");
    const friend = "friend-split@example.com";
    const device = "device-split@example.com";
    await wire(box.id, await person(friend), ["beam.send"]);
    await wire(box.id, await person(device), ["beam.send", "files.drop_offline"]);
    const refused = await drop({ cardId: box.id, filename: "a.txt" }, bytesOf("hi"), friend);
    expect([refused.status, refused.body.error?.code]).toEqual([403, "refused"]);
    expect(await objects(box.id)).toEqual([]);
    const queued = await drop({ cardId: box.id, filename: "a.txt" }, bytesOf("hi"), device);
    expect(queued.body).toMatchObject({ ok: true, data: { ok: true, filename: "a.txt", size: 2 } });
    expect(await objects(box.id)).toEqual([`_drops/${box.id}/${String(queued.body.data?.["dropId"])}`]);
  });

  it("deletes the object and fails invalid on a SHA-256 or size mismatch", async () => {
    const box = await machine("drop-mismatch");
    const bytes = bytesOf("hello");
    const wrongSha = await drop({ cardId: box.id, filename: "a.txt", sha256: "0".repeat(64) }, bytes);
    expect(wrongSha.body.error?.code).toBe("invalid");
    expect(wrongSha.body.error?.message).toContain("SHA-256");
    const short = await drop({ cardId: box.id, filename: "a.txt", size: 10 }, bytes);
    expect(short.body.error?.code).toBe("invalid");
    const long = await drop({ cardId: box.id, filename: "a.txt", size: 3 }, bytes);
    expect(long.body.error?.code).toBe("invalid");
    expect(await objects(box.id)).toEqual([]);
    expect(await rows(box.id)).toEqual([]);
  });

  it("refuses a bad name, a card that is no machine, a full queue, no sign-in and a Pause", async () => {
    const box = await machine("drop-refuse");
    expect((await drop({ cardId: box.id, filename: "../x" }, bytesOf("x"))).body.error?.code).toBe("invalid");
    const site = await made(
      "card.create",
      {
        name: "site",
        roomId: PRIVATE_ROOM_ID,
        placeId: null,
        capabilities: { workload: { driver: "site", hostname: "drop-refuse.example.com" } },
      },
      "cardId",
    );
    expect((await drop({ cardId: site, filename: "a.txt" }, bytesOf("x"))).body.error?.code).toBe("invalid");

    const anonymous = await worker.fetch(
      new Request(`https://${HOST}/public/op/files.drop_offline`, {
        method: "POST",
        headers: {
          "content-length": "1",
          "x-kitshn-input": JSON.stringify({
            cardId: box.id,
            filename: "a.txt",
            size: 1,
            sha256: "0".repeat(64),
          }),
        },
        body: bytesOf("x"),
      }),
      v3Env,
    );
    expect(anonymous.status).toBeGreaterThanOrEqual(400);

    // The quota counts every pending drop of the machine, by number and by bytes.
    const fill = (count: number, size: number) =>
      inDb((sql) => {
        for (let index = 0; index < count; index++)
          sql.exec(
            `INSERT INTO offline_drops (id, place_id, filename, size, sha256, sender, state, created_at, expires_at)
             VALUES (?, ?, 'f', ?, '', 'x', 'ready', 0, ?)`,
            crypto.randomUUID(),
            box.id,
            size,
            Date.now() + 3_600_000,
          );
      });
    await fill(1, MAX_PENDING_DROP_BYTES - 1);
    const big = await drop({ cardId: box.id, filename: "a.txt" }, bytesOf("xx"));
    expect([big.body.error?.code, big.body.error?.message]).toEqual([
      "refused",
      expect.stringContaining("bytes"),
    ]);
    await inDb((sql) => sql.exec("DELETE FROM offline_drops WHERE place_id = ?", box.id));
    await fill(MAX_PENDING_DROPS, 1);
    const many = await drop({ cardId: box.id, filename: "a.txt" }, bytesOf("x"));
    expect([many.body.error?.code, many.body.error?.message]).toEqual([
      "refused",
      expect.stringContaining("32"),
    ]);
    await inDb((sql) => sql.exec("DELETE FROM offline_drops WHERE place_id = ?", box.id));

    await inDb((sql) => putMeta(sql, PAUSE_MODE_KEY, "pause"));
    try {
      expect((await drop({ cardId: box.id, filename: "a.txt" }, bytesOf("x"))).body.error?.code).toBe(
        "paused",
      );
    } finally {
      await inDb((sql) => putMeta(sql, PAUSE_MODE_KEY, "off"));
    }
    expect(await objects(box.id)).toEqual([]);
  });
});

describe("/connect/drops", () => {
  it("names who sent a file without the address in their name", async () => {
    const box = await machine("drop-named");
    const id = "sender";
    await inDb((sql) => {
      const externalId = "sender@example.com";
      putMember(sql, { kind: "leaf", id, verifier: "person", externalId, body: { name: externalId } });
      putWire(sql, {
        id: "w-sender",
        targetKind: "card",
        targetId: box.id,
        who: id,
        level: "control",
        ops: null,
        needsPasskey: false,
        asks: null,
        endsAt: null,
      });
    });
    const sent = await drop({ cardId: box.id, filename: "a.txt" }, bytesOf("x"), "sender@example.com");
    expect(sent.body).toMatchObject({ ok: true });
    const { drops } = await (await box.send("/connect/drops")).json<{ drops: { sender: string }[] }>();
    expect(drops.map(({ sender }) => sender)).toEqual(["sender"]);
  });

  it("lets a machine list, download and ack only its own drops", async () => {
    const a = await machine("drop-a");
    const b = await machine("drop-b");
    const bytes = bytesOf("for machine a");
    const queued = await drop({ cardId: a.id, filename: "notes (1).txt", ttlSeconds: 3600 }, bytes);
    const dropId = String(queued.body.data?.["dropId"]);

    const listed = (await (await a.send("/connect/drops")).json()) as { drops: Record<string, unknown>[] };
    expect(listed.drops).toEqual([
      {
        id: dropId,
        filename: "notes (1).txt",
        size: bytes.byteLength,
        sha256: await sha(bytes),
        sender: expect.any(String),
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
    await drop({ cardId: box.id, filename: "old.txt", ttlSeconds: 3600 }, bytesOf("old"));
    await drop({ cardId: gone.id, filename: "lost.txt" }, bytesOf("lost"));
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

  it("wakes a connected daemon", async () => {
    const box = await machine("drop-wake");
    const daemon = async () => {
      const response = await box.send("/connect", { headers: { upgrade: "websocket" } });
      const socket = response.webSocket!;
      socket.accept();
      const messages: { type: string; challenge?: string }[] = [];
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string") messages.push(JSON.parse(event.data) as { type: string });
      });
      const until = async (type: string) => {
        for (let i = 0; i < 200 && !messages.some((message) => message.type === type); i++)
          await new Promise((resolve) => setTimeout(resolve, 10));
        return messages.find((message) => message.type === type);
      };
      const challenge = await until("challenge");
      const signature = await signText(box.key, connectText(HOST, box.id, String(challenge?.challenge)));
      socket.send(JSON.stringify({ type: "answer", signature, protocol: V3_PROTOCOL }));
      expect(await until("accepted")).toBeDefined();
      return { socket, messages, until };
    };
    const current = await daemon();
    await drop({ cardId: box.id, filename: "b.txt" }, bytesOf("b"));
    expect(await current.until("drops.ready")).toEqual({ type: "drops.ready" });
    current.socket.close(1000);
  });
});
