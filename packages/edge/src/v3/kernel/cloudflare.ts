// The bridge from the graph and the plugin exposures (capability 3) to the single Cloudflare reconciler (WP2.2).
import type { CardId, Graph } from "@kitshn/core";
import type * as store from "../db/store.ts";
import type { Registry } from "../plugins/registry.ts";
import { sqlCfObjectStore } from "../reconcile/client.ts";
import {
  reconcile,
  revokeSessionsForExpiredWires,
  type CfApiClient,
  type ReconcileResult,
} from "../reconcile/engine.ts";
import { planDesired, type Exposure } from "../reconcile/plan.ts";

export interface CloudflareConfig {
  readonly client: CfApiClient;
  /** Known limit: one zone holds every hostname. Revisit when cards expose hostnames in more than one zone. */
  readonly zoneId: string;
  /** The script of the kitshn Worker, which serves R2 files and the offline page. */
  readonly edgeScript: string;
  readonly serviceTokenId: (clientId: string) => string | null;
  /** The tunnel of a place card. null keeps the tunnel exposures of that place out of Cloudflare (fails closed). */
  readonly tunnelOf: (placeId: CardId) => string | null;
}

/**
 * The exposures of every card whose plugin declares them. A card whose body does not decode loses its exposures, so
 * its hostnames close and the rest of the map still reconciles; the error goes to the log.
 * Known limit: `offline` is always false, because the kernel has no machine state yet (K-1108). Revisit with WP3.
 */
export function exposuresOf(graph: Graph, registry: Registry, config: CloudflareConfig): Exposure[] {
  return [...graph.cards.values()].flatMap((card): Exposure[] => {
    let desired;
    try {
      desired = registry.exposuresOf({ id: card.id, kind: card.kind, body: card.body });
    } catch (error) {
      console.error(`v3 exposures of card ${card.id} failed; its hostnames stay closed`, error);
      return [];
    }
    return desired.flatMap(({ hostname, target }): Exposure[] => {
      const exposure = (planTarget: Exposure["target"]): Exposure[] => [
        { cardId: card.id, hostname, zoneId: config.zoneId, target: planTarget },
      ];
      switch (target.kind) {
        case "tunnel": {
          const tunnelId = config.tunnelOf(target.placeId);
          return tunnelId === null
            ? []
            : exposure({ kind: "tunnel", tunnelId, service: target.service, offline: false });
        }
        case "worker":
          return exposure({ kind: "worker", script: target.script });
        case "r2":
          return exposure({ kind: "r2" });
        case "external":
          return exposure({ kind: "external", cname: target.cname, offline: false });
      }
    });
  });
}

/** One reconciler run at `now`. With expired Wires it is the K-409 run, which also ends their Access sessions. */
export async function reconcileCloudflare(input: {
  readonly sql: SqlStorage;
  readonly graph: Graph;
  readonly registry: Registry;
  readonly config: CloudflareConfig;
  readonly now: number;
  readonly expired: readonly store.Wire[];
}): Promise<ReconcileResult> {
  const { sql, graph, registry, config, now, expired } = input;
  const plan = planDesired({
    graph,
    exposures: exposuresOf(graph, registry, config),
    now,
    edgeScript: config.edgeScript,
    serviceTokenId: config.serviceTokenId,
  });
  if (plan.missingTokens.length > 0)
    console.warn(`v3 tokens with no Access service token: ${plan.missingTokens.join(", ")}`);
  const run = { desired: plan.objects, store: sqlCfObjectStore(sql), client: config.client, now };
  return expired.length === 0 ? reconcile(run) : revokeSessionsForExpiredWires({ ...run, graph, expired });
}
