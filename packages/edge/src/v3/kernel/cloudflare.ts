// The bridge from the graph and the plugin exposures (capability 3) to the single Cloudflare reconciler (WP2.2).
import type { CardId, Graph } from "@kitshn/core";
import type { Service } from "../../../../daemon/src/v3/protocol.ts";
import * as store from "../db/store.ts";
import type { CloudflareApi } from "../plugins/cf-app.ts";
import type { Registry } from "../plugins/registry.ts";
import { sqlCfObjectStore } from "../reconcile/client.ts";
import {
  reconcile,
  revokeSessionsForExpiredWires,
  type CfApiClient,
  type ReconcileResult,
} from "../reconcile/engine.ts";
import { planDesired, type Exposure, type PlanInput } from "../reconcile/plan.ts";
import { daemonTunnels, placeMachines, type DaemonTunnel } from "./connect.ts";
import { serviceTokenIdOf } from "./graph.ts";
import { pauseModeOf } from "./op.ts";

export interface CloudflareConfig {
  readonly client: CfApiClient;
  /** Known limit: one zone holds every hostname. Revisit when cards expose hostnames in more than one zone. */
  readonly zoneId: string;
  /** The script of the kitshn Worker, which serves R2 files and the offline page. */
  readonly edgeScript: string;
  /** The tunnel of a place card. null keeps the tunnel exposures of that place out of Cloudflare (fails closed). */
  readonly tunnelOf: (placeId: CardId) => string | null;
}

/** The cloudflared ingress service of a daemon exposure. */
const ingressOf = (service: Service) =>
  service.kind === "port" ? `http://localhost:${service.port}` : `unix:${service.path}`;

/**
 * The exposures of every card whose plugin declares them, then the tunnel exposures that daemons reported (`daemon`,
 * from `daemonTunnels`). A card whose body does not decode loses its exposures, so its hostnames close and the rest of
 * the map still reconciles; the error goes to the log. A hostname that two cards declare stays with the first card
 * in id order, and a daemon exposure of a hostname that another exposure claims stays out, so no card can take a
 * hostname away or stop the plan. Hostnames compare in lowercase.
 * Known limit: `offline` is always false, because the kernel has no machine state yet (K-1108). Revisit with WP3.
 */
export function exposuresOf(
  graph: Graph,
  registry: Registry,
  config: CloudflareConfig,
  daemon: readonly (DaemonTunnel & { readonly placeId: CardId })[] = [],
): Exposure[] {
  const claimed = new Set<string>();
  const declared = declaredExposures(graph, registry, config).filter(({ cardId, hostname }) => {
    const host = hostname.toLowerCase();
    if (!claimed.has(host)) return claimed.add(host);
    console.warn(`v3 exposure ${hostname} of ${cardId} is claimed already; it stays out`);
    return false;
  });
  const reported = daemon.flatMap(({ placeId, cardId, hostname, service }): Exposure[] => {
    if (claimed.has(hostname.toLowerCase())) {
      console.warn(`v3 daemon exposure ${hostname} of ${cardId} is claimed already; it stays out`);
      return [];
    }
    const tunnelId = config.tunnelOf(placeId);
    if (tunnelId === null) return [];
    claimed.add(hostname.toLowerCase());
    const target = { kind: "tunnel", tunnelId, service: ingressOf(service), offline: false } as const;
    return [{ cardId, hostname, zoneId: config.zoneId, target }];
  });
  return [...declared, ...reported];
}

function declaredExposures(graph: Graph, registry: Registry, config: CloudflareConfig): Exposure[] {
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

/**
 * The Access service token id of each client id (K-402): a `token` leaf keeps it in its member body, a machine in its
 * place card. A client id that both name with different ids resolves to null, so Access leaves it out (fails closed).
 * A machine resolves through its client id (K-107), so the same rule holds for it.
 */
/** The Cloudflare account API: Worker log searches (agent-compat.ts) and machine provisioning (join.ts). */
export interface AccountApi {
  readonly accountId: string;
  readonly call: CloudflareApi["call"];
}

export function serviceTokenIds(sql: SqlStorage, graph: Graph): PlanInput["serviceTokenId"] {
  const ids = new Map<string, string | null>();
  const add = (clientId: string, tokenId: string) => {
    const seen = ids.get(clientId);
    if (seen === undefined) ids.set(clientId, tokenId);
    else if (seen !== tokenId) {
      console.error(`v3 client id ${clientId} names two Access service tokens; Access leaves it out`);
      ids.set(clientId, null);
    }
  };
  for (const member of graph.members.values()) {
    if (member.kind !== "leaf" || member.verifier !== "token") continue;
    const row = store.getMember(sql, member.id);
    if (row === null) throw new Error(`member ${member.id} went away while the plan ran`);
    const tokenId = serviceTokenIdOf(row.body);
    if (tokenId !== null) add(member.externalId, tokenId);
  }
  const machines = placeMachines(graph);
  for (const machine of machines.values())
    if (machine.serviceTokenId !== undefined) add(machine.clientId, machine.serviceTokenId);
  return ({ verifier, externalId }) => {
    const clientId = verifier === "token" ? externalId : machines.get(externalId as CardId)?.clientId;
    return clientId === undefined ? null : (ids.get(clientId) ?? null);
  };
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
    exposures: exposuresOf(graph, registry, config, daemonTunnels(sql, graph)),
    now,
    edgeScript: config.edgeScript,
    serviceTokenId: serviceTokenIds(sql, graph),
    pauseMode: pauseModeOf(sql),
  });
  if (plan.missingTokens.length > 0)
    console.warn(`v3 Members with no Access service token: ${plan.missingTokens.join(", ")}`);
  const run = { desired: plan.objects, store: sqlCfObjectStore(sql), client: config.client, now };
  return expired.length === 0 ? reconcile(run) : revokeSessionsForExpiredWires({ ...run, graph, expired });
}
