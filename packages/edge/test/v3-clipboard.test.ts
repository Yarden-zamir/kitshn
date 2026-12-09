import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { beforeEach, describe, expect, it } from "vitest";
import { putCard, putMeta } from "../src/v3/db/store.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, stubAccessCerts, devEnv } from "./access.ts";
import { legacyCard, legacyOpInput } from "../src/v3/db/testkit.ts";

/** The `clipboard` ops through the production Worker, with real Access tokens. */

const v3Env = env as unknown as V3Env;
const DEV_ENV = devEnv(v3Env);

beforeEach(() => stubAccessCerts());

type OpBody = {
  ok: boolean;
  data?: Record<string, unknown>;
  askId?: string;
  error?: { code: string; message: string };
};

/** A call of the localhost dev identity (owner@example.com), which seeds the demo map on its first request. */
const dev = (path: string, init: RequestInit = {}) =>
  worker.fetch(new Request(`http://localhost${path}`, init), DEV_ENV);

/** An op as the owner (`email` null), as a person with an Access token, or with no token at all (`anonymous`). */
async function op(name: string, input: unknown, email: string | null | "anonymous" = null) {
  const init = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(legacyOpInput(name, input)),
  };
  if (email === null) return { status: 200, body: (await (await dev(`/op/${name}`, init)).json()) as OpBody };
  const headers: Record<string, string> = { ...init.headers };
  if (email !== "anonymous") headers["cf-access-jwt-assertion"] = await accessToken("admin-aud", { email });
  const response = await worker.fetch(
    new Request(`https://kit.example.com/op/${name}`, { ...init, headers }),
    v3Env,
  );
  const text = await response.text();
  return {
    status: response.status,
    body: (text.startsWith("{") ? JSON.parse(text) : { ok: false }) as OpBody,
  };
}

async function made(name: string, input: unknown, field: string): Promise<string> {
  const answer = await op(name, input);
  expect(answer.body.ok, JSON.stringify(answer.body)).toBe(true);
  return String(answer.body.data?.[field]);
}

const person = (email: string) =>
  made(
    "member.set",
    { memberId: null, name: email.split("@")[0], kind: "leaf", verifier: "person", externalId: email },
    "memberId",
  );

const wire = (
  cardId: string,
  who: string,
  extra: { ops?: string[]; asks?: string; needsPasskey?: boolean } = {},
) =>
  made(
    "wire.set",
    {
      wireId: null,
      targetKind: "card",
      targetId: cardId,
      who,
      level: "use",
      ops: extra.ops ?? null,
      needsPasskey: extra.needsPasskey ?? false,
      asks: extra.asks ?? null,
      endsAt: null,
    },
    "wireId",
  );

const kernel = () => v3Env.KITSHN.getByName("kitshn");
const inDb = <R>(body: (sql: SqlStorage) => R) =>
  runInDurableObject(kernel(), (_, state) => body(state.storage.sql));

/** Ana signs in with a laptop and a phone email behind one identity; Bob and Carol are people of their own. */
async function people(name: string) {
  await dev("/api/state");
  const emails = {
    ana: `ana-${name}@example.com`,
    anaPhone: `ana-phone-${name}@example.com`,
    bob: `bob-${name}@example.com`,
    carol: `carol-${name}@example.com`,
  };
  const leaves = {
    ana: await person(emails.ana),
    anaPhone: await person(emails.anaPhone),
    bob: await person(emails.bob),
    carol: await person(emails.carol),
  };
  await made(
    "member.set",
    { memberId: null, name: `Ana ${name}`, kind: "identity", leafIds: [leaves.ana, leaves.anaPhone] },
    "memberId",
  );
  return { emails, leaves };
}

/** A machine card, written straight into the graph as a join leaves it. */
async function machine(id: string) {
  await inDb((sql) =>
    putCard(
      sql,
      legacyCard({ id, kind: "place", placeId: null, roomId: PRIVATE_ROOM_ID, body: { name: id } }),
    ),
  );
  return id;
}

/** Every value of every SQLite table of the kernel, as text. */
const everyRow = () =>
  inDb((sql) => {
    const tables = sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map((row) => row.name)
      .filter((name) => !name.startsWith("_cf_") && !name.startsWith("sqlite_"));
    const decoder = new TextDecoder();
    return tables.flatMap((table) =>
      sql
        .exec(`SELECT * FROM "${table}"`)
        .toArray()
        .flatMap((row) =>
          Object.values(row).map((value) =>
            value instanceof ArrayBuffer ? decoder.decode(value) : String(value),
          ),
        ),
    );
  });

describe("clipboard", () => {
  it("shares the principal slot across the leaves of an identity, and keeps other people out", async () => {
    const { emails } = await people("share");
    const wrote = await op("clipboard.write", { text: "token-123" }, emails.ana);
    expect(wrote.body).toMatchObject({ ok: true, data: { slot: "principal", bytes: 9, once: false } });
    expect((await op("clipboard.read", {}, emails.anaPhone)).body.data).toMatchObject({
      empty: false,
      text: "token-123",
    });
    expect((await op("clipboard.read", {}, emails.bob)).body.data).toEqual({ ok: true, empty: true });
    // Bob's write lands in his own slot: Ana's stays.
    expect((await op("clipboard.write", { text: "bob" }, emails.bob)).body.ok).toBe(true);
    expect((await op("clipboard.clear", {}, emails.bob)).body.data).toEqual({ ok: true, cleared: true });
    expect((await op("clipboard.read", { clear: true }, emails.ana)).body.data).toMatchObject({
      text: "token-123",
    });
    expect((await op("clipboard.read", {}, emails.anaPhone)).body.data).toEqual({ ok: true, empty: true });
  });

  it("gates a machine slot with use on the machine, by op, Ask and passkey", async () => {
    const { emails, leaves } = await people("machine");
    const box = await machine("box-clip");
    const write = (email: string) => op("clipboard.write", { cardId: box, text: "for the box" }, email);
    const read = (email: string) => op("clipboard.read", { cardId: box }, email);

    expect((await write(emails.carol)).body.error?.code).toBe("refused");
    expect((await read(emails.carol)).body.error?.code).toBe("refused");

    await wire(box, leaves.ana);
    expect((await write(emails.ana)).body.data).toMatchObject({ slot: "card" });
    // A machine slot is apart from Ana's own slot.
    expect((await op("clipboard.read", {}, emails.ana)).body.data).toEqual({ ok: true, empty: true });

    await wire(box, leaves.bob, { ops: ["clipboard.read"] });
    expect((await read(emails.bob)).body.data).toMatchObject({ empty: false, text: "for the box" });
    expect((await write(emails.bob)).body.error?.code).toBe("refused");

    await wire(box, leaves.carol, { asks: leaves.ana });
    const asked = await read(emails.carol);
    expect([asked.status, typeof asked.body.askId]).toEqual([202, "string"]);

    const dave = `dave-machine@example.com`;
    await wire(box, await person(dave), { needsPasskey: true });
    expect((await read(dave)).body.error?.code).toBe("passkey");
  });

  it("refuses a card that is no machine", async () => {
    const { emails, leaves } = await people("kind");
    const site = await made(
      "card.create",
      { kind: "site", roomId: PRIVATE_ROOM_ID, placeId: null, body: { hostname: "clip-kind.example.com" } },
      "cardId",
    );
    await wire(site, leaves.ana);
    const answer = await op("clipboard.write", { cardId: site, text: "x" }, emails.ana);
    expect(answer.body.error?.code).toBe("invalid");
  });

  it("refuses a caller with no sign-in", async () => {
    const answer = await op("clipboard.read", {}, "anonymous");
    expect(answer.body.ok).toBe(false);
    expect(answer.status).toBeGreaterThanOrEqual(400);
  });

  it("refuses writes and reads during a Pause, but still clears", async () => {
    const { emails } = await people("pause");
    expect((await op("clipboard.write", { text: "before" }, emails.ana)).body.ok).toBe(true);
    await inDb((sql) => putMeta(sql, PAUSE_MODE_KEY, "pause"));
    try {
      expect((await op("clipboard.write", { text: "x" }, emails.ana)).body.error?.code).toBe("paused");
      expect((await op("clipboard.read", {}, emails.ana)).body.error?.code).toBe("paused");
      expect((await op("clipboard.clear", {}, emails.ana)).body.data).toEqual({ ok: true, cleared: true });
    } finally {
      await inDb((sql) => putMeta(sql, PAUSE_MODE_KEY, "off"));
    }
  });

  it("never writes the text to SQLite, not even for an Ask", async () => {
    const { emails, leaves } = await people("sqlite");
    const box = await machine("box-sqlite");
    await wire(box, leaves.bob, { asks: leaves.ana });
    const marker = `clip-marker-${crypto.randomUUID()}`;
    expect((await op("clipboard.write", { text: marker }, emails.ana)).body.ok).toBe(true);
    const asked = await op("clipboard.write", { cardId: box, text: marker, once: true }, emails.bob);
    expect(asked.status).toBe(202);
    expect((await op("clipboard.read", {}, emails.anaPhone)).body.data).toMatchObject({ text: marker });
    const rows = await everyRow();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((value) => value.includes(marker))).toEqual([]);
  });
});
