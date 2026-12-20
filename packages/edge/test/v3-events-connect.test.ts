import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { NO_RECIPE_RUNTIME } from "@kitshn/core";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { beforeEach, describe, expect, it } from "vitest";
import { connectText, fingerprintOf, newMachineKey, signText } from "@kitshn/core/machine";
import { putCard, putMember } from "../src/v3/db/store.ts";
import { legacyCard, legacyOpInput } from "../src/v3/db/testkit.ts";
import worker, { type V3Env } from "../src/v3/worker.ts";
import { accessToken, devEnv, stubAccessCerts } from "./access.ts";

/** The `events` push and `deliveries.wake` of `/connect` (protocol 4.3), through the production Worker. */

const v3Env = env as unknown as V3Env;
const DEV_ENV = devEnv(v3Env);
const HOST = "kit.example.com";

beforeEach(() => stubAccessCerts());

type OpBody = { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } };
type Message = { type: string; [key: string]: unknown };

/** An op through `send`, which adds who calls. */
async function opThrough(
  send: (path: string, init: RequestInit) => Promise<Response>,
  name: string,
  input: unknown,
) {
  const response = await send(`/op/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(legacyOpInput(name, input)),
  });
  return (await response.json()) as OpBody;
}

/** An op of the owner (the localhost dev identity). */
const op = (name: string, input: unknown) =>
  opThrough((path, init) => worker.fetch(new Request(`http://localhost${path}`, init), DEV_ENV), name, input);

const kernel = () => v3Env.KITSHN.getByName("kitshn");

/** A machine with a key and the Access service token `<id>.access`, as a join leaves it. */
async function machine(id: string) {
  await worker.fetch(new Request("http://localhost/api/state"), DEV_ENV);
  const key = await newMachineKey();
  const fingerprint = await fingerprintOf(key.x);
  await runInDurableObject(kernel(), (_, state) => {
    const sql = state.storage.sql;
    putCard(
      sql,
      legacyCard({
        id,
        kind: "place",
        placeId: null,
        roomId: PRIVATE_ROOM_ID,
        body: {
          name: id,
          machine: { clientId: `${id}.access`, key: { kind: "public", publicKey: key.x, fingerprint } },
        },
      }),
    );
    putMember(sql, { id, kind: "leaf", verifier: "place", externalId: id, body: { name: id } });
  });
  const send = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cf-access-jwt-assertion", await accessToken("connect-aud", { common_name: `${id}.access` }));
    return worker.fetch(new Request(`https://${HOST}${path}`, { ...init, headers }), v3Env);
  };
  /** A daemon of this machine that speaks `protocol`. */
  const daemon = async (protocol: string) => {
    const response = await send("/connect", { headers: { upgrade: "websocket" } });
    const socket = response.webSocket!;
    socket.accept();
    const messages: Message[] = [];
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") messages.push(JSON.parse(event.data) as Message);
    });
    /** The `count`th message of `type`, once it came. */
    const until = async (type: string, count = 1) => {
      const of = () => messages.filter((message) => message.type === type);
      for (let i = 0; i < 300 && of().length < count; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      return of()[count - 1];
    };
    const challenge = await until("challenge");
    const signature = await signText(key, connectText(HOST, id, String(challenge?.["challenge"])));
    socket.send(JSON.stringify({ type: "answer", signature, protocol }));
    expect(await until("accepted")).toBeDefined();
    return { socket, messages, until };
  };
  return { id, op: (name: string, input: unknown) => opThrough(send, name, input), daemon };
}

const login = (placeId: string, offline: boolean) => ({
  on: "place.login",
  where: { subject: placeId },
  runOn: placeId,
  handler: { kind: "command", run: "echo hi" },
  ...(offline ? { offline: true } : {}),
});

describe("events on /connect (protocol 4.3)", () => {
  it("pushes events only to a daemon of 4.3, again after each change and Pause, and wakes it for a due delivery", async () => {
    const box = await machine("events-box");
    const old = await box.daemon("4.2.0");
    const created = await op("subscriptions.create", login(box.id, true));
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const subscriptionId = created.data?.["subscriptionId"];
    // A round trip, so the push of the change went out.
    await op("subscriptions.list", {});
    expect(old.messages.map((message) => message.type)).not.toContain("events");
    old.socket.close(1000);

    const daemon = await box.daemon("4.3.0");
    const trigger = { subscriptionId, on: "place.login", subjects: [box.id], run: "echo hi", maxAttempts: 4 };
    expect(await daemon.until("events")).toMatchObject({ subscribed: ["place.login"], triggers: [trigger] });
    // A Pause halts every delivery, offline ones too; the Resume gives them back.
    expect((await op("pause.set", { paused: true })).ok).toBe(true);
    expect(await daemon.until("events", 2)).toMatchObject({ subscribed: ["place.login"], triggers: [] });
    expect((await op("pause.set", { paused: false })).ok).toBe(true);
    expect(await daemon.until("events", 3)).toMatchObject({ triggers: [trigger] });
    expect((await op("subscriptions.delete", { subscriptionId })).ok).toBe(true);
    expect(await daemon.until("events", 4)).toMatchObject({ subscribed: [], triggers: [] });

    // A publish that writes a delivery for this machine wakes its daemon, which claims it.
    expect((await op("subscriptions.create", login(box.id, false))).ok).toBe(true);
    const published = await box.op("events.publish", {
      type: "place.login",
      subject: box.id,
      id: "boot-1-login",
      data: { placeId: box.id, bootId: "boot-1" },
    });
    expect(published.data).toMatchObject({ deliveries: 1 });
    expect(await daemon.until("deliveries.wake")).toEqual({ type: "deliveries.wake" });
    daemon.socket.close(1000);
  });

  it("records pinnedRecipes: false on the daemon socket, wakes a peer to take over, and stops single-machine deliveries with NO_RECIPE_RUNTIME", async () => {
    const first = await machine("recipe-a");
    const second = await machine("recipe-b");
    await runInDurableObject(kernel(), (_, state) => {
      putCard(
        state.storage.sql,
        legacyCard({
          id: "recipe-repo",
          kind: "repo",
          placeId: null,
          roomId: PRIVATE_ROOM_ID,
          body: { name: "recipe-repo", capabilities: { repo: { repo: "org/app", repoId: "1" } } },
        }),
      );
    });
    const d1 = await first.daemon("4.3.0");
    const d2 = await second.daemon("4.3.0");
    const handler = { kind: "recipe", repo: "recipe-repo", export: "onLogin", revision: "a".repeat(40) };
    const created = await op("subscriptions.create", {
      on: "place.login",
      where: { subject: first.id },
      runOn: [first.id, second.id],
      handler,
    });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const published = await first.op("events.publish", {
      type: "place.login",
      subject: first.id,
      id: "recipe-failover-1",
      data: { placeId: first.id, bootId: "boot-1" },
    });
    expect(published.data).toMatchObject({ deliveries: 1 });
    expect(await d1.until("deliveries.wake")).toEqual({ type: "deliveries.wake" });
    expect(await d2.until("deliveries.wake")).toEqual({ type: "deliveries.wake" });

    // Race order: second claims before first has reported pinnedRecipes: false, so second initially yields.
    expect((await second.op("deliveries.claim", { pinnedRecipes: true })).data).toEqual({ delivery: null });
    // First reports pinnedRecipes: false; edge stores it on first's socket attachment and re-wakes second.
    expect((await first.op("deliveries.claim", { pinnedRecipes: false })).data).toEqual({ delivery: null });
    expect(await d2.until("deliveries.wake", 2)).toEqual({ type: "deliveries.wake" });
    const leased = (await second.op("deliveries.claim", { pinnedRecipes: true })).data?.["delivery"] as {
      deliveryId: string;
      attempt: number;
      handler: { kind: string; export: string };
    } | null;
    expect(leased).toMatchObject({ handler: { kind: "recipe", export: "onLogin" } });
    expect(
      (
        await second.op("deliveries.complete", {
          deliveryId: leased!.deliveryId,
          attempt: leased!.attempt,
          outcome: { _tag: "ack" },
        })
      ).ok,
    ).toBe(true);

    // Single-machine runOn with no runtime stops dead with NO_RECIPE_RUNTIME instead of stranding pending.
    const solo = await op("subscriptions.create", {
      on: "place.wake",
      where: { subject: first.id },
      runOn: first.id,
      handler,
    });
    expect(solo.ok, JSON.stringify(solo)).toBe(true);
    const soloSubId = solo.data?.["subscriptionId"] as string;
    const wakePub = await first.op("events.publish", {
      type: "place.wake",
      subject: first.id,
      id: "recipe-solo-1",
      data: { placeId: first.id, sleptMs: 1000 },
    });
    expect(wakePub.data).toMatchObject({ deliveries: 1 });
    expect((await first.op("deliveries.claim", { pinnedRecipes: false })).data).toEqual({ delivery: null });
    const listed = await op("deliveries.list", { subscriptionId: soloSubId, state: "dead" });
    expect(listed.data?.["deliveries"]).toMatchObject([
      { event: { id: "recipe-solo-1" }, error: NO_RECIPE_RUNTIME },
    ]);

    d1.socket.close(1000);
    d2.socket.close(1000);
  });
});
