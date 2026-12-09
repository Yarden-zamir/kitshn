// @vitest-environment node
// The cf-app executors of a drop against the real `cf-app` edge plugin: what the map sends must decode there and
// deploy, also for a card that `card.create` made with no `script` and no `hostnames`.
import type { Card, CardId, JsonObject, RoomId } from "@kitshn/core/client";
import { describe, expect, it } from "vitest";
import { cfAppPlugin, type CloudflareApi } from "../../../../edge/src/v3/plugins/cf-app.ts";
import { PluginError } from "../../../../edge/src/v3/plugins/contract.ts";
import { createRegistry } from "../../../../edge/src/v3/plugins/registry.ts";
import { callPlugin } from "../../../../edge/src/v3/plugins/testkit.ts";
import { deployAssets, deployWorker, sitePages } from "./deploy.ts";
import { payloadOf } from "./normalize.ts";
import type { DropInput, DropOps } from "./types.ts";

const ROOM = "team" as RoomId;

/** A kitshn of one room: `card.create` keeps the capabilities as they are, `onDeploy` writes back what the kernel writes. */
function kitshn() {
  const cards = new Map<string, Card>();
  const cloudflare: string[] = [];
  const api: CloudflareApi = {
    async call<T>(method: string, path: string, body?: unknown) {
      cloudflare.push(`${method} ${path}`);
      if (path.endsWith("/assets-upload-session")) {
        const { manifest } = body as { manifest: Record<string, { hash: string }> };
        return { jwt: "session", buckets: [Object.values(manifest).map((each) => each.hash)] } as T;
      }
      return (method === "GET" ? [] : {}) as T;
    },
    async upload(path) {
      cloudflare.push(`UPLOAD ${path}`);
    },
    async uploadAssets(path, jwt) {
      cloudflare.push(`ASSETS ${path} ${jwt}`);
      return "completion";
    },
  };
  const plugin = cfAppPlugin({
    accountId: "acct",
    api,
    cards: { get: (id) => cards.get(id) ?? null },
    onDeploy: (cardId, deployed) => {
      const card = cards.get(cardId)!;
      const workload = card.capabilities.workload!;
      cards.set(cardId, {
        ...card,
        capabilities: {
          ...card.capabilities,
          workload: {
            ...workload,
            config: { ...workload.config, script: deployed.script, hostnames: [...deployed.hostnames] },
          },
        },
      });
    },
  });
  let next = 0;
  const ops: DropOps = {
    kernel: (async (name: string, input: { name: string; capabilities: Record<string, JsonObject> }) => {
      if (name !== "card.create") throw new Error(`unexpected ${name}`);
      next += 1;
      const cardId = `card${next}` as CardId;
      cards.set(cardId, {
        id: cardId,
        roomId: ROOM,
        placeId: null,
        name: input.name,
        icon: null,
        notes: "",
        links: [],
        tags: [],
        capabilities: Object.fromEntries(
          Object.entries(input.capabilities).map(([key, config]) => [
            key,
            { version: 1, config, grantedBy: null },
          ]),
        ),
      });
      return { ok: true, data: { cardId, changeId: "x" } };
    }) as DropOps["kernel"],
    plugin: async (name, input, bytes) => {
      try {
        return {
          ok: true,
          data: await callPlugin(plugin, name, input, bytes ? { body: bytes.stream() } : {}),
        };
      } catch (error) {
        if (error instanceof PluginError)
          return { ok: false, error: { code: error.code, message: error.message } };
        throw error;
      }
    },
    uploadBundle: async () => {
      throw new Error("no bundles here");
    },
  };
  return { cards, cloudflare, ops, registry: createRegistry([plugin]) };
}

const input = (hostname: string | null): DropInput => ({
  title: "blog",
  roomId: ROOM,
  machineId: null,
  hostname,
  port: null,
});

describe("cf-app drops against the cf-app plugin", () => {
  it("deploys a Worker with no address to the default script, and writes the script back", async () => {
    const { cards, cloudflare, ops, registry } = kitshn();
    const created = await ops.kernel("card.create", {
      name: "fresh",
      roomId: ROOM,
      placeId: null,
      capabilities: { workload: { driver: "cf-worker" } },
    });
    if (!created.ok) throw new Error("no card");
    // A card before its first deploy reads, summarizes and exposes nothing without throwing.
    const fresh = cards.get(created.data.cardId)!;
    expect(registry.exposuresOf(fresh)).toEqual([]);
    expect(registry.looks.get("cf-worker")?.card.summarize?.(fresh)).toEqual({
      status: "unknown",
      facts: [],
    });

    expect(await deployWorker("export default { fetch() {} }", input(null), ops)).toEqual({
      cardIds: ["card2"],
    });
    expect(cards.get("card2")?.capabilities.workload?.config).toEqual({
      driver: "cf-worker",
      script: "kitshn-card2",
      hostnames: [],
    });
    expect(cloudflare).toContain("UPLOAD /accounts/acct/workers/scripts/kitshn-card2");
  });

  it("deploys a Worker and a static site at an address", async () => {
    const { cards, ops, registry } = kitshn();
    await deployWorker("export default { fetch() {} }", input("w.example.com"), ops);
    expect(cards.get("card1")?.capabilities.workload?.config).toMatchObject({
      script: "kitshn-card1",
      hostnames: ["w.example.com"],
    });
    expect(registry.exposuresOf(cards.get("card1")!)).toEqual([
      {
        hostname: "w.example.com",
        target: { kind: "worker", script: "kitshn-card1" },
        offlineFallback: false,
      },
    ]);

    const site = payloadOf({
      files: [
        { path: "index.html", file: new File(["<p>hi</p>"], "index.html") },
        { path: "_headers", file: new File(["/*\n  X-A: b"], "_headers") },
      ],
      folderName: "blog",
    });
    await deployAssets(sitePages(site.files), input(null), ops);
    expect(cards.get("card2")?.capabilities.workload?.config).toMatchObject({
      script: "kitshn-card2",
      hostnames: [],
    });
  });
});
