import { runInDurableObject } from "cloudflare:test";
import { NO_RECIPE_RUNTIME } from "@kitshn/core";
import { PRIVATE_ROOM_ID } from "@kitshn/core/client";
import { beforeEach, describe, expect, it } from "vitest";
import { putCard } from "../src/v3/db/store.ts";
import { legacyCard } from "../src/v3/db/testkit.ts";
import { stubAccessCerts } from "./access.ts";
import { machine, opThrough } from "./machine.ts";
import { dev, kernel } from "./worker.ts";

/** The `events` push and `deliveries.wake` of `/connect` (protocol 4.3), through the production Worker. */

beforeEach(() => stubAccessCerts());

/** An op of the owner (the localhost dev identity). */
const op = (name: string, input: unknown) => opThrough(dev, name, input);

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
