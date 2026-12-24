// `POST /join/hooks/github` of the production Worker (K-2118): the webhook of the kitshn GitHub App, from the request
// to the deliveries that it writes in the Durable Object.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { MemberId, SubscriptionSpec } from "@kitshn/core";
import { migrateV3 } from "../src/v3/db/schema.ts";
import * as store from "../src/v3/db/store.ts";
import { card as fixture } from "../src/v3/db/testkit.ts";
import { EVENT_ROWS_PER_DAY, EventEngine } from "../src/v3/kernel/pubsub.ts";
import { MAX_WEBHOOK_BYTES, webhookSecret } from "../src/v3/plugins/github-webhook.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";

const v3Env = env as unknown as V3Env;
const APP_KEY = "the private key of the App";
const SECRET = await webhookSecret(APP_KEY);
const REPO_ID = 4242;
const object = () => v3Env.KITSHN.getByName("kitshn");

async function sign(body: Uint8Array<ArrayBuffer>, secret = SECRET) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
  return `sha256=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

const push = (sha = "a".repeat(40)) =>
  new Uint8Array(
    new TextEncoder().encode(
      JSON.stringify({
        ref: "refs/heads/main",
        before: "b".repeat(40),
        after: sha,
        repository: { id: REPO_ID, full_name: "Ann/Hooked", owner: { login: "ann" } },
        pusher: { name: "ann" },
      }),
    ),
  );

async function post(
  body: BodyInit | null,
  headers: Record<string, string>,
  appKey: string | null = APP_KEY,
): Promise<{ status: number; body: { ok: boolean; data?: unknown; error?: { code: string } } }> {
  const response = await worker.fetch(
    new Request("http://localhost/join/hooks/github", {
      method: "POST",
      body,
      headers,
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    } as RequestInit),
    { ...v3Env, ...(appKey === null ? {} : { GITHUB_APP_KEY: appKey }) },
  );
  return { status: response.status, body: (await response.json()) as never };
}

const signed = async (body: Uint8Array<ArrayBuffer>, delivery = crypto.randomUUID()) =>
  post(body, {
    "content-type": "application/json",
    "x-github-event": "push",
    "x-github-delivery": delivery,
    "x-hub-signature-256": await sign(body),
  });

/** A repo card of the repo `REPO_ID` in Room hooks, and a subscription of ana with an op handler to its pushes. */
const seed = () =>
  runInDurableObject(object(), (_, state) => {
    migrateV3(state.storage);
    const sql = state.storage.sql;
    store.putRoom(sql, { id: "hooks", parentRoomId: null, name: "hooks" });
    store.putCard(
      sql,
      fixture("hooked", {
        roomId: "hooks",
        capabilities: { repo: { repo: "ann/hooked", repoId: String(REPO_ID) } },
      }),
    );
    store.putMember(sql, {
      id: "ana-hooks",
      kind: "leaf",
      verifier: "person",
      externalId: "ana-hooks@example.com",
      body: {},
    });
    store.putWire(sql, {
      id: "w-ana-hooks",
      targetKind: "room",
      targetId: "hooks",
      who: "ana-hooks" as MemberId,
      level: "control",
      ops: null,
      needsPasskey: false,
      asks: null,
      endsAt: null,
    });
    const spec = {
      on: "github.pushed",
      where: { subject: "hooked" },
      handler: { kind: "op", op: "files.delete", input: { cardId: "hooked", path: "{event.sha}.txt" } },
      debounce: { period: 60_000 },
    } as unknown as SubscriptionSpec;
    new EventEngine(state.storage).putSubscription(
      "s-hooks",
      "ana-hooks" as MemberId,
      spec,
      Date.now(),
      Date.now(),
    );
  });

const deliveries = () =>
  runInDurableObject(object(), (_, state) =>
    state.storage.sql
      .exec<{ event_id: string }>("SELECT event_id FROM deliveries WHERE subscription_id = 's-hooks'")
      .toArray(),
  );

describe("POST /join/hooks/github", () => {
  it("is off with 503 while the Worker has no GitHub App", async () => {
    const answer = await post(push(), { "x-hub-signature-256": `sha256=${"0".repeat(64)}` }, null);
    expect([answer.status, answer.body.error?.code]).toEqual([503, "off"]);
  });

  it("refuses with 401 a missing, malformed or wrong signature, before it reads the body", async () => {
    const body = push();
    for (const header of [
      undefined,
      "sha1=abc",
      `sha256=${"z".repeat(64)}`,
      `sha256=${"0".repeat(63)}`,
      await sign(body, "other"),
    ]) {
      const answer = await post(body, header === undefined ? {} : { "x-hub-signature-256": header });
      expect([answer.status, answer.body.error?.code]).toEqual([401, "signature"]);
    }
  });

  it("refuses with 413 a body past 5 MB, also a chunked one that names no length", async () => {
    const big = new Uint8Array(MAX_WEBHOOK_BYTES + 1);
    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < big.length; at += 1024 * 1024)
          controller.enqueue(big.slice(at, at + 1024 * 1024));
        controller.close();
      },
    });
    const header = { "x-hub-signature-256": `sha256=${"0".repeat(64)}` };
    expect((await post(chunked, header)).status).toBe(413);
    expect((await post(big, { ...header, "content-length": String(big.length) })).status).toBe(413);
  });

  it("refuses with 400 a body that is no JSON, or a delivery with no id", async () => {
    const text = new Uint8Array(new TextEncoder().encode("not json"));
    expect((await signed(text)).status).toBe(400);
    const body = push();
    const noId = await post(body, { "x-github-event": "push", "x-hub-signature-256": await sign(body) });
    expect(noId.status).toBe(400);
  });

  it("takes a proven push with 202, delivers it once per GitHub delivery id, and arms the alarm", async () => {
    await seed();
    await runInDurableObject(object(), (_, state) => state.storage.deleteAlarm());
    const delivery = crypto.randomUUID();
    const first = await signed(push(), delivery);
    expect([first.status, first.body.data]).toEqual([202, { cards: 1, deliveries: 1 }]);
    // GitHub redelivers with the same id: nobody gets it twice.
    expect((await signed(push(), delivery)).body.data).toEqual({ cards: 1, deliveries: 0 });
    expect(await deliveries()).toEqual([{ event_id: delivery }]);
    // The debounce makes the delivery due in a minute: the alarm wakes for it on a quiet kitshn.
    await expect
      .poll(() => runInDurableObject(object(), (_, state) => state.storage.getAlarm()))
      .not.toBeNull();
  });

  it("answers 503 when the day's row budget is spent, so GitHub keeps the delivery to send again", async () => {
    await seed();
    await runInDurableObject(object(), (_, state) =>
      store.putMeta(
        state.storage.sql,
        `event_rows:${new Date().toISOString().slice(0, 10)}`,
        String(EVENT_ROWS_PER_DAY),
      ),
    );
    const answer = await signed(push("c".repeat(40)));
    expect([answer.status, answer.body.error?.code]).toEqual([503, "refused"]);
  });
});
