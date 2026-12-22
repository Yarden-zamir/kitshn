import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { KITSHN_ROOM_ID, type MemberId, type SubscriptionSpec } from "@kitshn/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deleteWire,
  getCard,
  putCard,
  putMember,
  putMeta,
  putRoom,
  putWire,
  type Wire,
} from "../src/v3/db/store.ts";
import { legacyCard, legacyOpInput } from "../src/v3/db/testkit.ts";
import { subscriberCaller } from "../src/v3/kernel/event-ops.ts";
import { nextExpiryDue } from "../src/v3/kernel/expiry.ts";
import { PAUSE_MODE_KEY } from "../src/v3/kernel/op.ts";
import { VAPID_META_KEY, writeDevices } from "../src/v3/kernel/parity.ts";
import { EventEngine } from "../src/v3/kernel/pubsub.ts";
import { generateVapidJwk } from "../src/v3/kernel/push.ts";
import worker, { TEST_IDENTITY_HEADER, TEST_OBJECT_HEADER, type TestEnv } from "./v3-kernel-worker.ts";

/**
 * The expiry of keys (kernel/expiry.ts): the alarm sweep that records each stage a key enters once, the typed events
 * with their key-name gate, the owner push, the alerts of the map and the retest of a key after a production write.
 */

const testEnv = env as unknown as TestEnv;
const stub = (object: string) => testEnv.KITSHN_V3.getByName(object);
const inDb = <R>(object: string, body: (sql: SqlStorage) => R) =>
  runInDurableObject(stub(object), (_, state) => body(state.storage.sql));

const DAY = 86_400_000;
const UPSTREAM = "https://api.upstream.dev/v1/verify";

type Who = "ana" | "bob" | "erin" | "dan";
type OpAnswer = { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } };

const identity = (who: Who) =>
  JSON.stringify({ verifier: "person", externalId: `${who}@example.com`, passkeyApp: false });

async function op(object: string, who: Who, name: string, input: unknown): Promise<OpAnswer> {
  const response = await worker.fetch(
    new Request(`https://kit.example.com/op/${name}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // A refusal, never an Ask: each test reads the verdict of the rule at once.
        "x-kitshn-no-ask": "1",
        [TEST_OBJECT_HEADER]: object,
        [TEST_IDENTITY_HEADER]: identity(who),
      },
      body: JSON.stringify(legacyOpInput(name, input)),
    }),
    testEnv,
  );
  return (await response.json()) as OpAnswer;
}

async function state(object: string, who: Who) {
  const response = await worker.fetch(
    new Request("https://kit.example.com/api/state", {
      headers: { [TEST_OBJECT_HEADER]: object, [TEST_IDENTITY_HEADER]: identity(who) },
    }),
    testEnv,
  );
  return (await response.json()) as {
    cards: { id: string; capabilities: { values_meta?: { config: Record<string, unknown> } } }[];
    cardAlerts: Record<string, { expiring: number; expired: number; failing: number }>;
  };
}

const wire = (id: string, fields: Partial<Wire>): Wire => ({
  id,
  targetKind: "card",
  targetId: "vault",
  who: "ana",
  level: "control",
  ops: null,
  needsPasskey: false,
  asks: null,
  endsAt: null,
  ...fields,
});

const SUBSCRIBERS = ["ana", "bob", "erin"] as const;

/**
 * ana owns kitshn and has a push device. bob holds only the events of the vault (`event:value.*`), so he may not learn
 * a key name; erin holds the events and the read of API_TOKEN. Each subscribes to `value.expiring` and `value.expired`
 * of the vault, which holds the secret API_TOKEN and the value ACCOUNT. dan holds nothing until a test wires him.
 */
async function seed() {
  const object = crypto.randomUUID();
  const jwk = await generateVapidJwk();
  await runInDurableObject(stub(object), (_, durable) => {
    const sql = durable.storage.sql;
    putRoom(sql, { id: "team", parentRoomId: null, name: "team" });
    putCard(
      sql,
      legacyCard({
        id: "vault",
        kind: "secret-store",
        placeId: null,
        roomId: "team",
        body: { name: "Vault" },
      }),
    );
    for (const id of [...SUBSCRIBERS, "dan"])
      putMember(sql, {
        id,
        kind: "leaf",
        verifier: "person",
        externalId: `${id}@example.com`,
        body: { name: id },
      });
    const events = ["event:value.expiring", "event:value.expired"];
    putWire(sql, wire("w-owner", { targetKind: "room", targetId: KITSHN_ROOM_ID }));
    putWire(sql, wire("w-bob", { who: "bob", ops: events }));
    putWire(sql, wire("w-erin", { who: "erin", ops: [...events, "secrets.read.API_TOKEN"] }));
    putMeta(sql, VAPID_META_KEY, jwk);
    for (const who of ["ana", "bob"])
      writeDevices(sql, who, [
        {
          id: `${who}-phone`,
          endpoint: `https://push.example.com/${who}`,
          keys: { p256dh: "p", auth: "a" },
          label: null,
          createdAt: 1,
        },
      ]);
    const engine = new EventEngine(durable.storage);
    for (const who of SUBSCRIBERS)
      for (const type of ["value.expiring", "value.expired"]) {
        const spec = {
          on: type,
          where: { subject: "vault" },
          handler: { kind: "op", op: "card.get", input: { cardId: "vault" } },
        } as unknown as SubscriptionSpec;
        engine.putSubscription(`s-${who}-${type}`, who as MemberId, spec, Date.now(), Date.now());
      }
  });
  for (const [name, key, value] of [
    ["secrets.set", "API_TOKEN", "tok-1"],
    ["values.set", "ACCOUNT", "acct-7"],
  ] as const)
    expect((await op(object, "ana", name, { cardId: "vault", key, value, preview: false })).ok).toBe(true);
  return object;
}

const setKeys = (object: string, keys: Record<string, unknown>) =>
  op(object, "ana", "card.set_capability", { cardId: "vault", capability: "values_meta", config: { keys } });

const sweep = (object: string, at: number) =>
  runInDurableObject(stub(object), (instance) => instance.sweepKeyExpiry(at));

const stageOf = (object: string, key = "API_TOKEN") =>
  inDb(
    object,
    (sql) =>
      sql
        .exec<{ last_warned_state: string }>(
          "SELECT last_warned_state FROM value_expiry_state WHERE card_id = 'vault' AND key = ?",
          key,
        )
        .toArray()[0]?.last_warned_state ?? null,
  );

/** The payloads each subscriber got, by subscription id. */
const delivered = (object: string) =>
  inDb(object, (sql) =>
    sql
      .exec<{ subscription_id: string; event: string }>(
        "SELECT subscription_id, event FROM deliveries ORDER BY created_at, subscription_id",
      )
      .toArray()
      .map((row) => [row.subscription_id, (JSON.parse(row.event) as { data: unknown }).data] as const),
  );

/** Waits for the pushes and the retests, which run in `waitUntil`. */
const settle = (object: string) => runInDurableObject(stub(object), (instance) => instance.backgroundDone());

/** The push titles since the last call, and to whom. */
async function takePushes(object: string) {
  await settle(object);
  return runInDurableObject(stub(object), (instance) =>
    instance.pushes
      .splice(0)
      .map(({ endpoint, message }) => [endpoint.split("/").at(-1), (message as { title: string }).title])
      .filter(([, title]) => String(title).startsWith("A key")),
  );
}

afterEach(() => vi.restoreAllMocks());

describe("the expiry sweep", () => {
  // The alarm of the object sweeps too (at the real time), so each step moves `expiresAt` around now instead of the clock.
  it("announces each stage of a key once, to subscribers who may name the key, and pushes its card title only", async () => {
    const object = await seed();
    const now = Date.now();
    const expiresAt = now + 30 * DAY;
    expect((await setKeys(object, { API_TOKEN: { expiresAt, warnBeforeDays: 7 } })).ok).toBe(true);
    expect(await inDb(object, (sql) => nextExpiryDue(sql, now))).toBe(expiresAt - 7 * DAY);
    await sweep(object, Date.now());
    expect(await stageOf(object)).toBeNull();
    expect(await delivered(object)).toEqual([]);

    const soon = now + 6 * DAY - 1000;
    expect((await setKeys(object, { API_TOKEN: { expiresAt: soon, warnBeforeDays: 7 } })).ok).toBe(true);
    await sweep(object, Date.now());
    expect(await stageOf(object)).toBe("expiring_window");
    const payload = { cardId: "vault", key: "API_TOKEN", expiresAt: soon, daysLeft: 6 };
    // bob holds the event but neither secrets.list nor the read of API_TOKEN, so he gets nothing.
    expect(await delivered(object)).toEqual([
      ["s-ana-value.expiring", payload],
      ["s-erin-value.expiring", payload],
    ]);
    // bob has a device too, but he may not name the key; the title never holds it.
    expect(await takePushes(object)).toEqual([["ana", "A key on Vault expires soon"]]);

    // Idempotent: the same stage writes and announces nothing.
    await sweep(object, Date.now());
    expect(await delivered(object)).toHaveLength(2);
    expect(await inDb(object, (sql) => nextExpiryDue(sql, now))).toBe(soon - DAY);

    expect((await setKeys(object, { API_TOKEN: { expiresAt: now + DAY / 2 } })).ok).toBe(true);
    await sweep(object, Date.now());
    expect(await stageOf(object)).toBe("expiring_24h");
    expect((await setKeys(object, { API_TOKEN: { expiresAt: now - 1 } })).ok).toBe(true);
    await sweep(object, Date.now());
    expect(await stageOf(object)).toBe("expired");
    const types = (await delivered(object)).map(([id]) => id);
    expect(types.filter((id) => id.startsWith("s-ana"))).toEqual([
      "s-ana-value.expiring",
      "s-ana-value.expiring",
      "s-ana-value.expired",
    ]);
    expect(types.some((id) => id.startsWith("s-bob"))).toBe(false);
    expect(await takePushes(object)).toEqual([
      ["ana", "A key on Vault expires soon"],
      ["ana", "A key on Vault expired"],
    ]);
    // An expired key changes stage no more.
    expect(await inDb(object, (sql) => nextExpiryDue(sql, Date.now()))).toBeNull();
  });

  it("starts again from ok when the key is rotated with a later expiresAt, and forgets a deleted key", async () => {
    const object = await seed();
    const now = Date.now();
    expect((await setKeys(object, { API_TOKEN: { expiresAt: now + DAY / 2 } })).ok).toBe(true);
    await sweep(object, Date.now());
    expect(await stageOf(object)).toBe("expiring_24h");
    // A key that enters at 24 hours announces that stage only.
    expect((await delivered(object)).filter(([id]) => id.startsWith("s-ana"))).toHaveLength(1);

    expect((await setKeys(object, { API_TOKEN: { expiresAt: now + 60 * DAY } })).ok).toBe(true);
    // The row is out of date, so the alarm is due at once.
    expect(await inDb(object, (sql) => nextExpiryDue(sql, now))).toBe(now);
    await sweep(object, Date.now());
    expect(await stageOf(object)).toBeNull();
    expect((await setKeys(object, { API_TOKEN: { expiresAt: now + 10 * DAY } })).ok).toBe(true);
    await sweep(object, Date.now());
    expect(await stageOf(object)).toBe("expiring_window");
    expect((await delivered(object)).filter(([id]) => id.startsWith("s-ana"))).toHaveLength(2);

    expect(
      (await op(object, "ana", "secrets.delete", { cardId: "vault", key: "API_TOKEN", preview: false })).ok,
    ).toBe(true);
    expect(await inDb(object, (sql) => nextExpiryDue(sql, now))).toBe(now);
    await sweep(object, Date.now());
    expect(await stageOf(object)).toBeNull();
    expect(await inDb(object, (sql) => nextExpiryDue(sql, now))).toBeNull();
  });

  it("shows the alerts of a card only from the keys that a viewer may name", async () => {
    const object = await seed();
    const now = Date.now();
    expect(
      (
        await setKeys(object, {
          API_TOKEN: { expiresAt: now - DAY, description: "CI token" },
          ACCOUNT: { expiresAt: now + 3 * DAY },
        })
      ).ok,
    ).toBe(true);
    expect((await state(object, "ana")).cardAlerts["vault"]).toEqual({ expiring: 1, expired: 1, failing: 0 });
    const erin = await state(object, "erin");
    expect(erin.cardAlerts["vault"]).toEqual({ expiring: 0, expired: 1, failing: 0 });
    expect(erin.cards.find((card) => card.id === "vault")?.capabilities.values_meta?.config["keys"]).toEqual({
      API_TOKEN: { expiresAt: now - DAY, description: "CI token" },
    });
    // bob may name no key: no metadata, and no alert.
    const bob = await state(object, "bob");
    expect(bob.cards.find((card) => card.id === "vault")?.capabilities.values_meta?.config["keys"]).toEqual(
      {},
    );
    expect(bob.cardAlerts["vault"]).toBeUndefined();
  });

  it("refuses key metadata that does not fit", async () => {
    const object = await seed();
    const refused = async (meta: Record<string, unknown>) =>
      (await setKeys(object, { API_TOKEN: meta })).error?.code;
    expect(await refused({ rotateUrl: "http://example.com/rotate" })).toBe("invalid");
    expect(await refused({ rotateUrl: "https://user:pw@example.com/" })).toBe("invalid");
    expect(await refused({ warnBeforeDays: 0 })).toBe("invalid");
    expect(await refused({ warnBeforeDays: 366 })).toBe("invalid");
    expect(await refused({ testAction: "Test-Token" })).toBe("invalid");
    expect(await refused({ expiresAt: -1 })).toBe("invalid");
    expect((await setKeys(object, { API_TOKEN: { allowInPreviews: false } })).ok).toBe(true);
  });
});

const verify = {
  kind: "http",
  title: "Test token",
  level: "control",
  hidden: true,
  url: UPSTREAM,
  headers: { Authorization: "Bearer {secret:API_TOKEN}" },
  schedule: "0 */8 * * *",
} as const;

let calls: string[] = [];
function upstream(...codes: number[]) {
  calls = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    calls.push(auth);
    const code = codes.shift();
    if (code === undefined) throw new Error("unexpected fetch");
    return new Response(null, { status: code });
  });
}

const health = async (object: string) => {
  const answer = await op(object, "ana", "actions.schedules", { cardId: "vault" });
  return (answer.data?.["schedules"] as Record<string, unknown>[] | undefined)?.find(
    (row) => row["actionName"] === "verify",
  );
};

describe("the retest after a production write of a key", () => {
  async function failing() {
    const object = await seed();
    expect((await op(object, "ana", "actions.configure", { cardId: "vault", actions: { verify } })).ok).toBe(
      true,
    );
    expect((await setKeys(object, { API_TOKEN: { testAction: "verify" } })).ok).toBe(true);
    upstream(401);
    expect((await op(object, "ana", "action.verify", { cardId: "vault" })).ok).toBe(true);
    await settle(object);
    expect(await health(object)).toMatchObject({ lastStatus: "failing", consecutiveFailures: 1 });
    return object;
  }

  it("runs the testAction with the new key, which turns it ok at once", async () => {
    const object = await failing();
    upstream(200);
    const set = await op(object, "ana", "secrets.set", {
      cardId: "vault",
      key: "API_TOKEN",
      value: "tok-2",
      preview: false,
    });
    expect(set.ok).toBe(true);
    await settle(object);
    expect(calls).toEqual(["Bearer tok-2"]);
    expect(await health(object)).toMatchObject({ lastStatus: "ok", consecutiveFailures: 0, lastError: null });
  });

  it("forgets the failures in a row first, and never runs for a preview value or while kitshn is paused", async () => {
    const object = await failing();
    upstream();
    const preview = await op(object, "ana", "secrets.set", {
      cardId: "vault",
      key: "API_TOKEN",
      value: "tok-preview",
      preview: true,
    });
    expect(preview.ok).toBe(true);
    await settle(object);
    expect(calls).toEqual([]);
    expect(await health(object)).toMatchObject({ consecutiveFailures: 1 });

    await inDb(object, (sql) => putMeta(sql, PAUSE_MODE_KEY, "pause"));
    // A Pause refuses writes too: a write under a Pause never starts a retest.
    const paused = await op(object, "ana", "secrets.set", {
      cardId: "vault",
      key: "API_TOKEN",
      value: "tok-3",
      preview: false,
    });
    await settle(object);
    expect(calls).toEqual([]);
    expect(paused.error?.code).toBe("paused");
  });

  it("keeps the write when the retest fails", async () => {
    const object = await failing();
    upstream(500);
    const set = await op(object, "ana", "secrets.set", {
      cardId: "vault",
      key: "API_TOKEN",
      value: "tok-4",
      preview: false,
    });
    expect(set.ok).toBe(true);
    await settle(object);
    expect(calls).toEqual(["Bearer tok-4"]);
    // The failures in a row started again from 0, so this is the first one.
    expect(await health(object)).toMatchObject({ lastStatus: "failing", consecutiveFailures: 1 });
    expect((await state(object, "ana")).cardAlerts["vault"]).toEqual({ expiring: 0, expired: 0, failing: 1 });
  });
});

describe("the retest, its cause and its failures in a row", () => {
  it("records the delivery of an op handler behind the write as the cause of the retest Job (K-2106)", async () => {
    const object = await seed();
    expect((await op(object, "ana", "actions.configure", { cardId: "vault", actions: { verify } })).ok).toBe(
      true,
    );
    expect((await setKeys(object, { API_TOKEN: { testAction: "verify" } })).ok).toBe(true);
    upstream(200);
    const cause = { deliveryId: "d-writer", depth: 2 };
    const outcome = await runInDurableObject(stub(object), (instance) =>
      instance.op(
        subscriberCaller("ana" as MemberId, cause),
        "secrets.set",
        legacyOpInput("secrets.set", { cardId: "vault", key: "API_TOKEN", value: "tok-9", preview: false }),
      ),
    );
    expect(outcome.result.ok).toBe(true);
    await settle(object);
    expect(calls).toEqual(["Bearer tok-9"]);
    const job = (await health(object))?.["lastJobId"];
    expect(
      await inDb(object, (sql) =>
        sql.exec("SELECT delivery_id, depth FROM job_causes WHERE job_id = ?", String(job)).toArray(),
      ),
    ).toEqual([{ delivery_id: "d-writer", depth: 2 }]);
  });

  it("keeps the failures in a row when the retest does not start", async () => {
    const object = await seed();
    // dan defines the test, then loses the card: each retest is skipped as unauthorized.
    await inDb(object, (sql) => putWire(sql, wire("w-dan", { who: "dan" })));
    expect((await op(object, "dan", "actions.configure", { cardId: "vault", actions: { verify } })).ok).toBe(
      true,
    );
    expect((await setKeys(object, { API_TOKEN: { testAction: "verify" } })).ok).toBe(true);
    upstream(401);
    expect((await op(object, "ana", "action.verify", { cardId: "vault" })).ok).toBe(true);
    await settle(object);
    expect(await health(object)).toMatchObject({ consecutiveFailures: 1 });
    await inDb(object, (sql) => deleteWire(sql, "w-dan"));
    upstream();
    expect(
      (
        await op(object, "ana", "secrets.set", {
          cardId: "vault",
          key: "API_TOKEN",
          value: "t",
          preview: false,
        })
      ).ok,
    ).toBe(true);
    await settle(object);
    expect(calls).toEqual([]);
    expect(await health(object)).toMatchObject({
      lastOutcome: "skipped:unauthorized",
      consecutiveFailures: 2,
    });
  });

  it("runs no http test that does not send the key that was written", async () => {
    const object = await seed();
    expect((await op(object, "ana", "actions.configure", { cardId: "vault", actions: { verify } })).ok).toBe(
      true,
    );
    expect((await setKeys(object, { ACCOUNT: { testAction: "verify" } })).ok).toBe(true);
    upstream();
    expect(
      (await op(object, "ana", "values.set", { cardId: "vault", key: "ACCOUNT", value: "a", preview: false }))
        .ok,
    ).toBe(true);
    await settle(object);
    expect(calls).toEqual([]);
  });
});

describe("key names in event ops (K-2119)", () => {
  async function delivering() {
    const object = await seed();
    await runInDurableObject(stub(object), (_, durable) => {
      const spec = {
        on: "value.expiring",
        where: { subject: "vault", match: { key: "API_TOKEN" } },
        handler: { kind: "op", op: "card.get", input: { cardId: "vault" } },
      } as unknown as SubscriptionSpec;
      new EventEngine(durable.storage).putSubscription(
        "s-ana-match",
        "ana" as MemberId,
        spec,
        Date.now(),
        Date.now(),
      );
    });
    expect((await setKeys(object, { API_TOKEN: { expiresAt: Date.now() + 3 * DAY } })).ok).toBe(true);
    await sweep(object, Date.now());
    return object;
  }

  it("lists no delivery or subscription that names a key to a manager who may not name it", async () => {
    const object = await delivering();
    const lists = async (who: Who) => ({
      deliveries: (await op(object, who, "deliveries.list", {})).data?.["deliveries"] as unknown[],
      subscriptions: (
        ((await op(object, who, "subscriptions.list", {})).data?.["subscriptions"] ?? []) as { id: string }[]
      ).map((sub) => sub.id),
    });
    const ana = await lists("ana");
    expect(JSON.stringify(ana.deliveries)).toContain("API_TOKEN");
    expect(ana.subscriptions).toContain("s-ana-match");

    // dan manages the subscriptions of the vault, narrowed to the two list ops: he learns no key name.
    await inDb(object, (sql) =>
      putWire(sql, wire("w-dan", { who: "dan", ops: ["deliveries.list", "subscriptions.list"] })),
    );
    const dan = await lists("dan");
    expect(dan.deliveries).toEqual([]);
    expect(dan.subscriptions).toContain("s-ana-value.expiring");
    expect(dan.subscriptions).not.toContain("s-ana-match");
    expect(JSON.stringify(dan)).not.toContain("API_TOKEN");
  });

  it("refuses a subscription to an event that names keys unless the subscriber may name them", async () => {
    const object = await seed();
    const subscribe = (who: Who, match?: Record<string, string>) =>
      op(object, who, "subscriptions.create", {
        on: "value.expiring",
        where: { subject: "vault", ...(match === undefined ? {} : { match }) },
        handler: { kind: "op", op: "action.verify", input: { cardId: "vault" } },
      });
    const answers = [
      await subscribe("bob"),
      await subscribe("erin"),
      await subscribe("erin", { key: "ACCOUNT" }),
      await subscribe("erin", { key: "API_TOKEN" }),
    ];
    expect(answers.map((answer) => answer.error?.code ?? answer.ok)).toEqual([
      "refused",
      "refused",
      "refused",
      true,
    ]);
    expect(answers[1]?.error?.message).toContain("where.match.key");
    expect((await subscribe("ana")).ok).toBe(true);
  });
});

const checkAccount = {
  kind: "http",
  title: "Check account",
  level: "control",
  hidden: true,
  url: UPSTREAM,
  headers: { "X-Account": "{value:ACCOUNT}" },
} as const;

const storedMeta = (object: string) =>
  inDb(object, (sql) => getCard(sql, "vault")?.capabilities.values_meta?.config["keys"]);
const storedActions = (object: string) =>
  inDb(
    object,
    (sql) => getCard(sql, "vault")?.capabilities.actions?.config as Record<string, Record<string, unknown>>,
  );

describe("writes of key metadata", () => {
  it("links a test or rotate Action only when it exists and the writer may run it", async () => {
    const object = await seed();
    expect((await op(object, "ana", "actions.configure", { cardId: "vault", actions: { verify } })).ok).toBe(
      true,
    );
    // dan reads API_TOKEN and sets key metadata, but may not run verify.
    const ops = ["card.set_capability", "secrets.set", "secrets.read.API_TOKEN"];
    await inDb(object, (sql) => putWire(sql, wire("w-dan", { who: "dan", ops })));
    const link = (who: Who, meta: Record<string, unknown>) =>
      op(object, who, "card.set_capability", {
        cardId: "vault",
        capability: "values_meta",
        config: { keys: { API_TOKEN: meta } },
      });
    expect((await link("dan", { testAction: "verify" })).error?.code).toBe("refused");
    expect((await link("dan", { rotateAction: "verify" })).error?.code).toBe("refused");
    const missing = await link("ana", { testAction: "nope" });
    expect([missing.error?.code, missing.error?.message]).toEqual([
      "invalid",
      expect.stringContaining("no Action nope"),
    ]);
    await inDb(object, (sql) => putWire(sql, wire("w-dan", { who: "dan", ops: [...ops, "action.verify"] })));
    expect((await link("dan", { testAction: "verify" })).ok).toBe(true);
    // A link that stays needs nothing new.
    await inDb(object, (sql) => putWire(sql, wire("w-dan", { who: "dan", ops })));
    expect((await link("dan", { testAction: "verify", description: "CI token" })).ok).toBe(true);
  });

  it("keeps the metadata of the keys that a writer may not name, and refuses a change to one", async () => {
    const object = await seed();
    expect(
      (
        await op(object, "ana", "actions.configure", {
          cardId: "vault",
          actions: { verify, check_account: checkAccount },
        })
      ).ok,
    ).toBe(true);
    const hidden = { allowInPreviews: false, expiresAt: Date.now() + 90 * DAY, testAction: "check_account" };
    expect((await setKeys(object, { API_TOKEN: { testAction: "verify" }, ACCOUNT: hidden })).ok).toBe(true);

    // erin reads API_TOKEN only, so her view of the vault holds that key alone; her write keeps ACCOUNT.
    await inDb(object, (sql) =>
      putWire(sql, wire("w-erin-meta", { who: "erin", ops: ["card.set_capability"] })),
    );
    const write = (keys: Record<string, unknown>) =>
      op(object, "erin", "card.set_capability", {
        cardId: "vault",
        capability: "values_meta",
        config: { keys },
      });
    const visible = { testAction: "verify", description: "CI token" };
    expect((await write({ API_TOKEN: visible })).ok).toBe(true);
    expect(await storedMeta(object)).toEqual({ API_TOKEN: visible, ACCOUNT: hidden });
    const refused = await write({ API_TOKEN: visible, ACCOUNT: { allowInPreviews: true } });
    expect([refused.error?.code, refused.error?.message]).toEqual([
      "refused",
      expect.stringContaining("secrets.list"),
    ]);
    expect(await storedMeta(object)).toEqual({ API_TOKEN: visible, ACCOUNT: hidden });
    // A hidden key in a write is refused identically whether a guessed testAction matches the stored one or not.
    const guessRight = await write({ API_TOKEN: visible, ACCOUNT: { testAction: "check_account" } });
    const guessWrong = await write({ API_TOKEN: visible, ACCOUNT: { testAction: "verify" } });
    expect(guessRight.error).toEqual(guessWrong.error);
    expect(guessRight.error?.code).toBe("refused");
    const guess = await write({ API_TOKEN: visible, ACCOUNT: hidden });
    expect(guess.error?.code).toBe("refused");
  });

  it("names a key on a write only through a Wire that the session's passkey covers", async () => {
    const object = await seed();
    const meta = { description: "CI token" };
    expect((await setKeys(object, { API_TOKEN: meta })).ok).toBe(true);
    await inDb(object, (sql) => {
      putWire(sql, wire("w-dan-meta", { who: "dan", ops: ["card.set_capability"] }));
      putWire(sql, wire("w-dan-read", { who: "dan", ops: ["secrets.read.API_TOKEN"], needsPasskey: true }));
    });
    // The map shows dan the key name, since his Wire reads it with a passkey ...
    const shown = (await state(object, "dan")).cards.find((card) => card.id === "vault");
    expect(Object.keys(shown?.capabilities.values_meta?.config["keys"] ?? {})).toEqual(["API_TOKEN"]);
    // ... but a write with no passkey may not change its metadata.
    const refused = await op(object, "dan", "card.set_capability", {
      cardId: "vault",
      capability: "values_meta",
      config: { keys: { API_TOKEN: { description: "mine" } } },
    });
    expect(refused.error?.code).toBe("refused");
    expect(await storedMeta(object)).toEqual({ API_TOKEN: meta });
  });

  it("keeps who defined an Action that stays as it was, and its webhook token, when another is added", async () => {
    const object = await seed();
    const hook = {
      kind: "http",
      title: "Hook",
      level: "control",
      url: UPSTREAM,
      trigger: "webhook",
    } as const;
    expect((await op(object, "ana", "actions.configure", { cardId: "vault", actions: { hook } })).ok).toBe(
      true,
    );
    const before = (await storedActions(object))["hook"]!;
    expect(before["grantedBy"]).toBe("ana");
    expect(typeof before["webhookNonce"]).toBe("string");

    await inDb(object, (sql) => putWire(sql, wire("w-dan", { who: "dan" })));
    expect(
      (await op(object, "dan", "actions.configure", { cardId: "vault", actions: { hook, verify } })).ok,
    ).toBe(true);
    const after = await storedActions(object);
    expect(after["hook"]).toEqual(before);
    expect(after["verify"]?.["grantedBy"]).toBe("dan");

    // A change of the Action makes the writer its definer; a webhook keeps its token.
    expect(
      (
        await op(object, "dan", "actions.configure", {
          cardId: "vault",
          actions: { hook: { ...hook, title: "Hook 2" }, verify },
        })
      ).ok,
    ).toBe(true);
    const changed = (await storedActions(object))["hook"]!;
    expect([changed["grantedBy"], changed["webhookNonce"]]).toEqual(["dan", before["webhookNonce"]]);
  });

  it("appends without taking over a revoked schedule or overwriting newer definitions", async () => {
    const object = await seed();
    await inDb(object, (sql) => putWire(sql, wire("w-dan", { who: "dan" })));
    const task = {
      kind: "http",
      title: "Check",
      level: "control",
      url: UPSTREAM,
      schedule: "0 6 * * *",
      trigger: "webhook",
    };
    const write = (who: Who, input: object) =>
      op(object, who, "actions.configure", { cardId: "vault", ...input });
    expect((await write("dan", { actions: { task } })).ok).toBe(true);
    const before = (await storedActions(object))["task"]!;
    await inDb(object, (sql) => deleteWire(sql, "w-dan"));
    expect((await write("ana", { append: { verify } })).ok).toBe(true);
    const after = await storedActions(object);
    expect(after["task"]).toEqual(before);
    expect(after["task"]?.["grantedBy"]).toBe("dan");
    expect(after["verify"]?.["grantedBy"]).toBe("ana");
    for (const invalid of [
      { append: { task: verify } },
      { append: { a: verify, b: verify } },
      { append: {} },
      {},
      { actions: null, append: { verify } },
    ])
      expect((await write("ana", invalid)).ok).toBe(false);
    expect(await storedActions(object)).toEqual(after);
  });

  it("watches no key that holds metadata but no value", async () => {
    const object = await seed();
    expect((await setKeys(object, { GHOST: { expiresAt: Date.now() - DAY } })).ok).toBe(true);
    expect(await inDb(object, (sql) => nextExpiryDue(sql, Date.now()))).toBeNull();
    await sweep(object, Date.now());
    expect(await stageOf(object, "GHOST")).toBeNull();
    expect(await delivered(object)).toEqual([]);
    expect((await state(object, "ana")).cardAlerts["vault"]).toBeUndefined();
  });

  it("enforces Action link and key-visibility checks on change.undo, card.remove_capability, card.create and prototype names", async () => {
    const object = await seed();
    expect((await op(object, "ana", "actions.configure", { cardId: "vault", actions: { verify } })).ok).toBe(
      true,
    );

    // Minor 3: prototype property names like "constructor" are not Actions.
    const proto = await setKeys(object, { API_TOKEN: { testAction: "constructor" } });
    expect(proto.error?.code).toBe("invalid");

    // Minor 4: card.create with values_meta testAction is refused (new card has no Actions).
    const created = await op(object, "ana", "card.create", {
      roomId: "team",
      name: "Fresh",
      capabilities: { values_meta: { keys: { API_TOKEN: { testAction: "verify" } } } },
    });
    expect(created.error?.code).toBe("invalid");

    // Minor 1: an unauthorized caller gets `refused` before Action existence is checked (no oracle).
    const probe = await op(object, "dan", "card.set_capability", {
      cardId: "vault",
      capability: "values_meta",
      config: { keys: { API_TOKEN: { testAction: "nope" } } },
    });
    expect(probe.error?.code).toBe("refused");

    // I-A (I1 bypass via Undo): dan lacks action.verify, so he cannot Undo ana's removal of testAction.
    expect(
      (await setKeys(object, { API_TOKEN: { testAction: "verify" }, ACCOUNT: { expiresAt: 111 } })).ok,
    ).toBe(true);
    const removedLink = await setKeys(object, { API_TOKEN: {}, ACCOUNT: { expiresAt: 111 } });
    expect(removedLink.ok).toBe(true);
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-dan-undo", {
          who: "dan",
          ops: ["card.set_capability", "change.undo", "secrets.read.API_TOKEN"],
        }),
      ),
    );
    const undoLink = await op(object, "dan", "change.undo", {
      changeId: String(removedLink.data?.["changeId"]),
    });
    expect(undoLink.error?.code).toBe("refused");

    // I-A (I2 bypass via Undo): erin reads only API_TOKEN, so she cannot Undo a change that altered ACCOUNT.
    const changedAccount = await setKeys(object, { API_TOKEN: {}, ACCOUNT: { expiresAt: 222 } });
    expect(changedAccount.ok).toBe(true);
    await inDb(object, (sql) =>
      putWire(
        sql,
        wire("w-erin-undo", {
          who: "erin",
          ops: ["card.set_capability", "card.remove_capability", "change.undo"],
        }),
      ),
    );
    const undoHidden = await op(object, "erin", "change.undo", {
      changeId: String(changedAccount.data?.["changeId"]),
    });
    expect(undoHidden.error?.code).toBe("refused");

    // Minor 2: erin cannot remove values_meta while it holds a hidden key (ACCOUNT).
    const removeHidden = await op(object, "erin", "card.remove_capability", {
      cardId: "vault",
      capability: "values_meta",
    });
    expect(removeHidden.error?.code).toBe("refused");

    // Whole-capability Undo by dan (who sees no ACCOUNT) is refused after ana removes values_meta.
    const removedCap = await op(object, "ana", "card.remove_capability", {
      cardId: "vault",
      capability: "values_meta",
    });
    expect(removedCap.ok).toBe(true);
    const undoCap = await op(object, "dan", "change.undo", {
      changeId: String(removedCap.data?.["changeId"]),
    });
    expect(undoCap.error?.code).toBe("refused");
  });
});
