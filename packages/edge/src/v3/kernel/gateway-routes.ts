import {
  canonicalJson,
  cardTarget,
  decodeOpInput,
  effectiveAudience,
  EVERYONE_MEMBER_ID,
  gatewayRouteKeys,
  isFullGrant,
  isJsonObject,
  isMachineCard,
  machinePlace,
  placeIngress,
  previewLink,
  workloadDriver,
  workloadIngress,
  type CardId,
  type DaemonGrants,
  type Graph,
  type OpInput,
  type PauseMode,
  line,
  routeWords,
  said,
} from "@kitshn/core";
import { getCard, getMeta, putMetaIfAbsent, deleteMeta } from "../db/store.ts";
import { findLeaf } from "./graph.ts";

type Configuration = OpInput<"routes.configure">;
type Binding = Configuration & { readonly placeId: CardId };

/** A machine that finished its join: it has a client and a place leaf. */
export function joinedMachine(graph: Graph, id: CardId) {
  const card = graph.cards.get(id);
  const machine = card?.capabilities.place?.config["machine"];
  return Boolean(
    card &&
    isMachineCard(card) &&
    isJsonObject(machine) &&
    typeof machine["clientId"] === "string" &&
    machine["clientId"] !== "" &&
    findLeaf(graph, "place", id) !== null,
  );
}

const joinedLan = (graph: Graph, id: CardId) =>
  joinedMachine(graph, id) && placeIngress(graph.cards.get(id)!) === "lan";

/**
 * The machine of a workload that a gateway may serve, or null. The gateway must be a joined machine with LAN ingress.
 * The workload must be `lan` (`workloadIngress`) on a joined machine: every workload of a LAN machine, or a LAN workload
 * of a machine that also serves tunnel cards.
 */
export function routeSource(graph: Graph, { cardId, gatewayId }: Configuration) {
  const app = graph.cards.get(cardId);
  if (!app || isMachineCard(app) || previewLink(app)) return null;
  const placeId = machinePlace(app);
  const driver = workloadDriver(app);
  return placeId &&
    driver &&
    driver !== "cf-worker" &&
    joinedMachine(graph, placeId) &&
    workloadIngress(graph, app) === "lan" &&
    joinedLan(graph, gatewayId)
    ? placeId
    : null;
}

// A pending approval belongs to these three Card identities. Remember their current
// generation only when an Ask is actually opened. A move, rejoin, removal or change
// of binding retires the generation even if Undo restores identical Card fields.
const reviewKey = (id: string) => `gateway-review:${id}` as const;
export function routeApproval(sql: SqlStorage, input: Configuration) {
  const revision = getMeta(sql, "graph_revision");
  if (!revision) throw new Error("Missing graph revision");
  const source = getCard(sql, input.cardId)?.placeId;
  const ids = [...new Set([input.cardId, input.gatewayId, ...(source ? [source] : [])])];
  const generations = ids.map((id) => [id, getMeta(sql, reviewKey(id)) ?? revision] as const);
  return {
    revision,
    generations,
    remember: () => {
      for (const [id, value] of generations) putMetaIfAbsent(sql, reviewKey(id), value);
    },
  };
}

/** Run only after the rule. A new listener must never displace another workload on the gateway. */
export function routeReview(sql: SqlStorage, graph: Graph, input: Configuration) {
  const source = routeSource(graph, input);
  if (!source)
    return "Choose a non-preview LAN workload on a joined machine and a gateway on a joined LAN machine.";
  const bindings = readRoutes(sql, input.gatewayId);
  const taken = new Set(
    bindings.filter((b) => b.cardId !== input.cardId).flatMap((b) => b.routes.flatMap(gatewayRouteKeys)),
  );
  for (const key of input.routes.flatMap(gatewayRouteKeys)) {
    if (taken.has(key))
      return "Conflicting gateway routes. Choose a different listener or remove the existing route first.";
    taken.add(key);
  }
  const previous = bindings.find((b) => b.cardId === input.cardId);
  const lines = [line.change(`Workload machine ${source}`)];
  if (previous)
    lines.push(line.change(said`Replaces the routes of the app: ${previous.routes.map(routeWords)}`.text));
  if (input.routes.length)
    lines.push(
      line.open("Anyone can connect while the app is public."),
      input.serveOffline
        ? line.final("Offline service can outlast revocation until reconnection or public access expiry.")
        : line.change("Close routes when the gateway policy expires."),
    );
  return lines;
}

/** Only a stored binding at the current source can confirm a previous approval. */
export function routesMatch(sql: SqlStorage, graph: Graph, input: Configuration) {
  const source = routeSource(graph, input);
  if (!source || !input.routes.length) return false;
  const previous = readRoutes(sql, input.gatewayId).find((b) => b.cardId === input.cardId);
  return (
    previous?.placeId === source &&
    Boolean(previous.serveOffline) === Boolean(input.serveOffline) &&
    canonicalJson(previous.routes) === canonicalJson(input.routes)
  );
}

export function writeRoutes(sql: SqlStorage, input: Configuration, placeId: CardId) {
  const { cardId, gatewayId, routes, serveOffline } = input;
  if (!routes.length)
    sql.exec("DELETE FROM gateway_routes WHERE gateway_id=? AND card_id=?", gatewayId, cardId);
  else
    sql.exec(
      `INSERT INTO gateway_routes(gateway_id,card_id,place_id,routes,serve_offline) VALUES(?,?,?,?,?)
    ON CONFLICT(gateway_id,card_id) DO UPDATE SET place_id=excluded.place_id,routes=excluded.routes,serve_offline=excluded.serve_offline`,
      gatewayId,
      cardId,
      placeId,
      JSON.stringify(routes),
      serveOffline ? 1 : 0,
    );
  deleteMeta(sql, reviewKey(cardId));
  sql.exec("UPDATE meta SET value=hex(randomblob(16)) WHERE key='graph_revision'");
}

export function readRoutes(sql: SqlStorage, gatewayId: CardId): Binding[] {
  const bindings: Binding[] = [];
  for (const row of sql.exec<{ card_id: string; place_id: string; routes: string; serve_offline: number }>(
    "SELECT card_id,place_id,routes,serve_offline FROM gateway_routes WHERE gateway_id=? ORDER BY card_id",
    gatewayId,
  )) {
    try {
      const input = decodeOpInput("routes.configure", {
        cardId: row.card_id,
        gatewayId,
        routes: JSON.parse(row.routes),
        serveOffline: row.serve_offline === 1,
      });
      if (input.routes.length) bindings.push({ ...input, placeId: row.place_id as CardId });
    } catch {
      /* An unreadable binding grants nothing. Other apps still receive policy. */
    }
  }
  return bindings;
}

/** Recompute at each lease boundary. Never carry a public grant past its last independent Wire. */
export function gatewayRoutes(
  graph: Graph,
  bindings: readonly Binding[],
  now: number,
  mode: PauseMode,
): NonNullable<DaemonGrants["gatewayRoutes"]> {
  if (mode === "lockdown") return [];
  return bindings.flatMap((binding) => {
    const { cardId, placeId, routes, serveOffline } = binding;
    if (routeSource(graph, binding) !== placeId) return [];
    const grants = effectiveAudience(graph, cardTarget(cardId), now).grants.filter(
      (grant) => grant.leafId === EVERYONE_MEMBER_ID && isFullGrant(grant) && !grant.needsPasskey,
    );
    if (!grants.length) return [];
    const offlineUntil = grants.reduce<number | null>(
      (end, { endsAt }) => (end === null || endsAt === null ? null : Math.max(end, endsAt)),
      0,
    );
    return [{ cardId, placeId, routes, ...(serveOffline ? { offlineUntil } : {}) }];
  });
}
