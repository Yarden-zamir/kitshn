import { request } from "node:http";
import {
  DEPLOY_SESSION_PATH,
  SESSION_PATH,
  fresh,
  largeText,
  localConnection,
  probeRelay,
  probeSession,
  routeText,
  sessionHostname,
  tunnelText,
  type LocalRouteState,
  type RouteScope,
  type RouteResult,
} from "@kitshn/core/client";
import { EXIT, nameWithId, usage } from "./common.ts";
import { sessionLoginMessage } from "./help.ts";
import { findPlace, readState, availableSessionRoute, type Remote } from "./remote.ts";
import type { Fetch } from "./client.ts";
import type { SessionRoute } from "./session.ts";

/** Use the same local proxy as a Session, including its policy and service identity. */
const localFetch =
  (socketPath: string): Fetch =>
  (url, init) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path: url.pathname,
          method: "HEAD",
          headers: init.headers as Record<string, string>,
          signal: init.signal ?? undefined,
        },
        (response) => {
          response.resume();
          resolve(
            new Response(null, {
              status: response.statusCode ?? 500,
              headers: response.headers as Record<string, string>,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });

async function check(remote: Remote, route: SessionRoute, scope: RouteScope): Promise<RouteResult> {
  if (route.kind === "relay")
    return probeRelay(
      remote.fetch,
      new URL(DEPLOY_SESSION_PATH, route.server),
      await route.credentials(),
      scope,
    );
  if (route.kind === "link")
    return probeSession(
      localFetch(route.socket),
      new URL("/" + scope.machine + SESSION_PATH, "http://localhost"),
      {},
      scope.generation,
    );
  return probeSession(
    remote.fetch,
    new URL(SESSION_PATH, "https://" + scope.destination),
    route.headers,
    scope.generation,
  );
}

const localText: Readonly<Record<LocalRouteState, string>> = {
  // The WebSocket of Node takes no certificate (session.ts).
  ready: process.versions.bun
    ? "used if this computer is in the same Wi-Fi or Ethernet as the machine. kitshn cp says at its end which way it took"
    : "possible, but only the installed kitshn goes straight to a machine, not the one from npm",
  off: "switched off for this machine",
  old: "not used until this machine has its update",
  none: "not used, because this machine names no local address or switched it off itself",
};

export async function connection(remote: Remote, name: string, json: boolean) {
  const state = await readState(remote.client, { _passive: true });
  const machine = findPlace(state.places, name) ?? usage("Choose a visible machine by name or ID.");
  const { placeId, connection: info } = machine;
  const agent =
    info?.agent ??
    (machine.connected ? (machine.protocol === "legacy" ? "legacy" : "connected") : "disconnected");
  const host = state.zone ? sessionHostname(placeId, state.zone) : null;
  const generation = info?.generation;
  const tunnel = info ? localConnection(info).tunnel : null;
  let result: RouteResult = { outcome: "unavailable" };
  let kind: RouteScope["route"] | null = null;
  let attemptedAt: number | null = null;
  let stale = false;
  if (state.lockdown) result = { outcome: "lockdown" };
  else if (machine.checkAllowed === false) result = { outcome: "refused" };
  // Asked too early, this computer keeps for minutes that the name does not exist.
  else if (machine.opening) result = { outcome: "unreachable" };
  else if (generation && host && agent === "connected" && state.viewerId && machine.checkAllowed === true) {
    const route = await availableSessionRoute(remote);
    if (!route) result = { outcome: "login" };
    else {
      kind = route.kind === "relay" ? "ci-relay" : route.kind === "link" ? "local-link" : "direct";
      const scope: RouteScope = {
        viewer: state.viewerId,
        machine: placeId,
        generation,
        operation: "session",
        route: kind,
        destination: host,
      };
      attemptedAt = Date.now();
      result = await check(remote, route, scope);
      const after = await readState(remote.client, { _passive: true });
      const current = after.places.find((place) => place.placeId === placeId);
      stale =
        after.viewerId !== state.viewerId ||
        after.zone !== state.zone ||
        current?.connection?.generation !== generation ||
        !current.checkAllowed ||
        after.lockdown ||
        !fresh(attemptedAt, Date.now());
    }
  }
  const at = (ms: number) => new Date(ms).toISOString();
  const label = stale ? "Stale · " + routeText[result.outcome] : routeText[result.outcome];
  const hint = stale
    ? "Check again before continuing."
    : agent === "disconnected"
      ? "Check kitshn status on the machine."
      : agent === "legacy"
        ? "Update the machine agent."
        : result.outcome === "login"
          ? attemptedAt === null
            ? sessionLoginMessage(remote.client.server)
            : "Sign in with the same identity."
          : machine.opening
            ? "kitshn still makes its address at Cloudflare. Try again in a moment."
            : result.outcome === "refused"
              ? "Check this identity’s route access."
              : result.outcome === "unreachable"
                ? "Check the tunnel and try the route again."
                : result.outcome === "unavailable"
                  ? "This machine has no compatible route check."
                  : null;
  remote.io.out(
    json
      ? JSON.stringify({
          placeId,
          agent,
          lastSeen: info?.lastSeen ?? null,
          tunnel,
          localRoute: machine.localRoute ?? null,
          route: kind,
          operation: "session",
          attemptedAt,
          stale,
          ...result,
        })
      : [
          nameWithId(machine.name, placeId) +
            " · Agent " +
            agent +
            (info?.lastSeen ? " · Last seen " + at(info.lastSeen) : ""),
          tunnel
            ? tunnelText[tunnel.state] +
              " · " +
              at(tunnel.observedAt) +
              (fresh(tunnel.observedAt, Date.now()) ? "" : " · Stale")
            : "Tunnel not checked",
          ...(tunnel?.large ? [largeText(tunnel.large, at)] : []),
          "Session" +
            (kind ? " via " + kind : "") +
            " · " +
            label +
            (result.http ? " · HTTP " + result.http : "") +
            (attemptedAt ? " · " + at(attemptedAt) : ""),
          ...(machine.localRoute ? ["Local network " + localText[machine.localRoute]] : []),
          ...(hint ? [hint] : []),
        ].join("\n"),
  );
  return !stale && result.outcome === "reached" ? EXIT.ok : EXIT.failed;
}
