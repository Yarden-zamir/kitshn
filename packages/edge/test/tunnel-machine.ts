import { runInDurableObject } from "cloudflare:test";
import { KITSHN_ROOM_ID, type JsonObject } from "@kitshn/core";
import { trackSql } from "../src/v3/db/cost.ts";
import {
  getCfObject,
  putCard,
  putCfObject,
  putMember,
  putMeta,
  putPluginKv,
  putRoom,
  putWire,
} from "../src/v3/db/store.ts";
import { card } from "../src/v3/db/testkit.ts";
import { type CloudflareConfig, reconcileCloudflare } from "../src/v3/kernel/cloudflare.ts";
import { DAEMON_EXPOSURES_KIND } from "../src/v3/kernel/connect.ts";
import { loadGraph } from "../src/v3/kernel/graph.ts";
import { exposureScopeKey } from "../src/v3/kernel/hosts.ts";
import type { Registry } from "../src/v3/plugins/registry.ts";
import type { CloudflaredRule } from "../src/v3/reconcile/plan.ts";
import type { FakeCloudflare } from "../src/v3/reconcile/testkit.ts";
import { stub, wire } from "./kernel.ts";

export const HOST = (name: string) => `${name}.example.com`;
export const START = 1_800_000_000_000;

export interface Machine {
  readonly sql: SqlStorage;
  readonly cf: FakeCloudflare;
  /** Another machine beside `mac`, with the tunnel `tun-<id>`. */
  place(id: string): void;
  /** A Compose app with the address `HOST(id)`, or a card with other capabilities. */
  card(id: string, more?: { capabilities?: Record<string, JsonObject>; on?: string }): void;
  /** What the daemon reports: the port of each address. */
  report(ports: Record<string, number>, more?: { plugin?: string; on?: string }): void;
  run(at?: number): Promise<Awaited<ReturnType<typeof reconcileCloudflare>> & { rowsRead: number }>;
  /** The rules that Cloudflare serves, without the catch-all. */
  live(tunnel?: string): CloudflaredRule[];
  edit(change: (rules: CloudflaredRule[]) => CloudflaredRule[], tunnel?: string): void;
  port(name: string): string | undefined;
  /** Takes the rules of one app out of what kitshn stored, but not out of the tunnel. */
  forget(name: string): void;
}

/** Works on a new kitshn with the machine `mac`, whose only reconciler runs are those of `run`. */
export async function onMachine(
  work: (machine: Machine) => Promise<void>,
  zones: Partial<CloudflareConfig> = { zone: "example.com" },
) {
  await runInDurableObject(stub(crypto.randomUUID()), async (instance, state) => {
    const inner = instance as unknown as {
      cloudflare(): CloudflareConfig;
      cloudflareOnce: object | null;
      registry(): Registry;
    };
    const config = { ...inner.cloudflare(), ...zones };
    // Only the runs of the test itself.
    inner.cloudflareOnce = null;
    const { sql } = state.storage;
    const { cf } = instance;
    putMeta(sql, "pages_known", "1");
    putRoom(sql, { id: "team", parentRoomId: null, name: "Team" });
    putMember(sql, {
      id: "ana",
      kind: "leaf",
      verifier: "person",
      externalId: "ana@example.com",
      body: { name: "ana" },
    });
    putWire(sql, wire("w-owner", { targetId: KITSHN_ROOM_ID }));
    const place = (id: string) =>
      putCard(
        sql,
        card(id, {
          roomId: "team",
          capabilities: { place: { machine: { clientId: `${id}.access`, tunnelId: `tun-${id}` } } },
        }),
      );
    place("mac");
    const live = (tunnel = "tun-mac") => {
      const answer = cf.liveTunnels.get(tunnel) as { config: { ingress: CloudflaredRule[] } } | undefined;
      return (answer?.config.ingress ?? []).filter((rule) => rule.hostname !== undefined);
    };
    const machine: Machine = {
      sql,
      cf,
      live,
      place,
      card: (
        id,
        { capabilities = { workload: { driver: "compose", hostname: HOST(id) } }, on = "mac" } = {},
      ) => putCard(sql, card(id, { roomId: "team", placeId: on, capabilities })),
      report: (ports, { plugin = "compose", on = "mac" } = {}) =>
        putPluginKv(
          sql,
          DAEMON_EXPOSURES_KIND,
          exposureScopeKey(on as never, plugin),
          new TextEncoder().encode(
            JSON.stringify(
              Object.entries(ports).map(([name, port]) => ({
                cardId: name.split(".")[0],
                hostname: HOST(name.split(".").at(-1)!),
                service: { kind: "port", port },
              })),
            ),
          ).buffer as ArrayBuffer,
        ),
      run: async (now = START) => {
        const meter = trackSql(sql);
        const result = await reconcileCloudflare({
          sql: meter.sql,
          graph: loadGraph(sql),
          registry: inner.registry(),
          config,
          now,
          expired: [],
        });
        return { ...result, rowsRead: meter.cost().rowsRead };
      },
      edit: (change, tunnel = "tun-mac") =>
        void cf.liveTunnels.set(tunnel, {
          source: "cloudflare",
          config: { ingress: [...change(live(tunnel)), { service: "http_status:404" }] },
        }),
      port: (name) => live().find((rule) => rule.hostname === HOST(name) && !rule.path)?.service,
      forget: (name) => {
        const row = getCfObject(sql, "tunnel_ingress", "tun-mac")!;
        const applied = row.applied as { body: { ingress: CloudflaredRule[] } };
        const ingress = applied.body.ingress.filter((rule) => rule.hostname !== HOST(name));
        putCfObject(sql, {
          ...row,
          applied: { ...applied, body: { ...applied.body, ingress } } as unknown as typeof row.applied,
        });
      },
    };
    await work(machine);
  });
}
