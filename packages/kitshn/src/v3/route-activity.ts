import { RouteEvidence, type RouteScope } from "@kitshn/core/client";
import type { OpClient } from "./client.ts";
import type { SessionRoute } from "./session.ts";
import type { Place } from "./remote.ts";

// A CLI command can open several Sessions. A client owns one identity and never writes activity to disk.
const activity = new WeakMap<
  OpClient,
  { viewer: string; routes: RouteEvidence; generations: Map<string, string> }
>();
export function rememberConnections(client: OpClient, viewer: string, places: readonly Place[]) {
  const previous = activity.get(client);
  const generations = new Map<string, string>();
  for (const place of places)
    if (place.connection?.generation) generations.set(place.placeId, place.connection.generation);
  const routes = previous?.viewer === viewer ? previous.routes : new RouteEvidence();
  activity.set(client, { viewer, generations, routes });
}
export const clientRoutes = (client: OpClient) => activity.get(client)?.routes;
export const routeKind = (route: SessionRoute) =>
  route.kind === "relay" ? "ci-relay" : route.kind === "link" ? "local-link" : "direct";
export function observeDial(
  client: OpClient,
  route: SessionRoute,
  placeId: string,
  direct: string,
  operation: RouteScope["operation"],
) {
  const cache = activity.get(client);
  const generation = cache?.generations.get(placeId);
  if (!cache?.viewer || !generation) return;
  const scope: RouteScope = {
    viewer: cache.viewer,
    machine: placeId,
    generation,
    route: routeKind(route),
    operation,
    destination: new URL(direct).host,
  };
  return cache.routes.begin(scope);
}
