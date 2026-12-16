import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  FRESH_MS,
  RouteEvidence,
  fresh,
  placeIngress,
  routeText,
  tunnelText,
  type MachineConnection,
  type RouteScope,
  type CardId,
  type RouteObservation,
  type RouteResult,
} from "@kitshn/core/client";
import { watchSessions } from "../lib/route-activity.ts";
import { Button } from "../primitives/Button.tsx";
import { Dot, type DotState } from "../primitives/Dot.tsx";
import type { RoomsSnapshot, RoomsSource } from "../rooms/source.ts";

type Detail = {
  info: MachineConnection;
  scope: RouteScope | null;
  observation: RouteObservation | undefined;
  label: string;
  dot: DotState;
  waiting: boolean;
  now: number;
  app: (destination: string) => { observe: () => void; attempt: number | undefined };
  check: () => Promise<void>;
};
function clientMemory(viewer: string | undefined, source: RoomsSource) {
  return { viewer, source, routes: new RouteEvidence(), last: new Map<string, RouteScope>() };
}
const Context = createContext<(id: CardId) => Detail | null>(() => null);
export const useConnections = () => useContext(Context);
export function useConnection(id: CardId) {
  return useContext(Context)(id);
}

function scopeFor(snapshot: RoomsSnapshot, id: CardId): RouteScope | null {
  const generation = snapshot.connections?.[id]?.generation;
  const card = snapshot.graph.cards.find((c) => c.id === id);
  if (!generation || !card) return null;
  return {
    machine: id,
    viewer: snapshot.viewer,
    generation,
    operation: "session",
    route: "browser-relay",
    destination: location.origin + "/" + placeIngress(card),
  };
}

/** One memory per map identity. Never serialize a caller's attempts into a snapshot or another tab. */
export function Connections({
  snapshot,
  source,
  refresh,
  live,
  children,
}: {
  snapshot: RoomsSnapshot | null;
  source: RoomsSource;
  refresh: () => Promise<RoomsSnapshot | undefined>;
  live: boolean;
  children: ReactNode;
}) {
  // RouteEvidence updates in place. Two events in the same millisecond must both refresh consumers.
  "use no memo";
  const [version, update] = useReducer((previous: number) => previous + 1, 0);
  const now = Date.now();
  const cache = useMemo(() => clientMemory(snapshot?.viewer, source), [source, snapshot?.viewer]);
  const current = useRef(snapshot);
  useLayoutEffect(() => {
    current.current = snapshot;
  }, [snapshot]);
  useEffect(() => {
    const invalidate = () => {
      cache.routes.stale();
      update();
    };
    const network = (navigator as Navigator & { connection?: EventTarget }).connection;
    network?.addEventListener("change", invalidate);
    window.addEventListener("offline", invalidate);
    window.addEventListener("online", invalidate);
    window.addEventListener("pageshow", invalidate);
    return () => {
      network?.removeEventListener("change", invalidate);
      window.removeEventListener("offline", invalidate);
      window.removeEventListener("online", invalidate);
      window.removeEventListener("pageshow", invalidate);
    };
  }, [cache]);
  useLayoutEffect(() => {
    if (!live) {
      cache.routes.stale();
      update();
    }
    return watchSessions((machine) => {
      const scope = current.current && scopeFor(current.current, machine as CardId);
      if (!scope) return;
      const finish = cache.routes.begin(scope);
      return (result) => {
        const latest = current.current && scopeFor(current.current, machine as CardId);
        if (latest?.generation !== scope.generation || latest.destination !== scope.destination) return;
        if (finish(result)) {
          cache.last.set(machine, scope);
          update();
        }
      };
    });
  }, [cache, live]);
  // Wake only when evidence expires or a retry becomes available. This timer performs no I/O.
  useEffect(() => {
    const deadlines = Object.values(snapshot?.connections ?? {}).map(
      (c) => (c.tunnel?.observedAt ?? 0) + FRESH_MS,
    );
    for (const scope of cache.last.values()) {
      deadlines.push(cache.routes.retryAt(scope), (cache.routes.read(scope)?.attemptedAt ?? 0) + FRESH_MS);
    }
    const clock = Date.now();
    const delay = Math.min(...deadlines.filter((n) => n > clock)) - clock;
    if (!Number.isFinite(delay)) return;
    const timer = setTimeout(update, delay + 1);
    return () => clearTimeout(timer);
  }, [cache, snapshot, version]);
  function detail(id: CardId): Detail | null {
    const info = snapshot?.connections?.[id];
    if (!snapshot || !info) return null;
    const scope = scopeFor(snapshot, id);
    const last = cache.last.get(id);
    const previous = last?.viewer === snapshot.viewer ? last : undefined;
    const old = previous && cache.routes.read(previous, now);
    const observed = scope && cache.routes.read(scope, now);
    const observation = observed ?? (old ? { ...old, stale: true } : undefined);
    const freshRoute = observation && !observation.stale && live ? observation : null;
    const label = !live
      ? "Status stale"
      : info.agent === "disconnected"
        ? "Agent disconnected"
        : info.agent === "legacy"
          ? "Legacy agent"
          : freshRoute
            ? freshRoute.outcome === "reached"
              ? "Online via relay"
              : routeText[freshRoute.outcome]
            : observation
              ? "Route stale"
              : "Agent connected";
    const dot: DotState = !live
      ? "unknown"
      : info.agent === "disconnected" || freshRoute?.outcome === "unreachable"
        ? "offline"
        : freshRoute?.outcome === "reached"
          ? "online"
          : "unknown";
    return {
      info,
      scope,
      observation,
      label,
      dot,
      now,
      app: (destination) => {
        if (!scope) return { observe: () => {}, attempt: undefined };
        const route: RouteScope = {
          ...scope,
          route: scope.destination.endsWith("/lan") ? "lan" : "app",
          operation: "app",
          destination,
        };
        const observed = cache.routes.read(route, now);
        return {
          attempt: observed?.attemptedAt,
          observe: () => {
            // A sandboxed frame fires load on errors too. Record the attempt only, without another request.
            cache.routes.begin(route)({ outcome: "unknown" });
            update();
          },
        };
      },
      waiting: !!scope && cache.routes.retryAt(scope) > now,
      check: async () => {
        const latest = await refresh();
        if (!latest) {
          cache.routes.stale();
          update();
          return;
        }
        if (latest.viewer !== snapshot.viewer) return;
        const target = scopeFor(latest, id);
        if (!target || !source.checkRoute) return;
        cache.last.set(id, target);
        const request = source.checkRoute;
        await cache.routes.check(target, async (): Promise<RouteResult> => {
          if (latest.pauseMode === "lockdown") return { outcome: "lockdown" };
          return request(target);
        });
        update();
      },
    };
  }
  return <Context.Provider value={detail}>{children}</Context.Provider>;
}

const when = (at: number) => {
  const time = new Date(at);
  return time.toDateString() === new Date().toDateString()
    ? time.toLocaleTimeString([], { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : time.toLocaleString();
};
export function ConnectionDetails({ id }: { id: CardId }) {
  const detail = useConnection(id);
  const [busy, setBusy] = useState(false);
  if (!detail) return null;
  const { info, observation: route, scope, now, waiting, check } = detail;
  const { tunnel } = info;

  const retry = async () => {
    setBusy(true);
    try {
      await check();
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="machine-section connection" aria-label="Session route">
      <div className="ops-row">
        <span className="label">Browser relay · Session</span>
        <span className="grow" />
        <Button size="sm" disabled={busy || waiting} onClick={() => void retry()}>
          {busy ? "Checking…" : waiting ? "Retry shortly" : "Check again"}
        </Button>
      </div>
      <div role="status" className="machine-section">
        <div className="ops-row">
          <Dot state={detail.dot} label={detail.label} />
          <strong>
            {route ? (route.stale ? "Stale · " : "") + routeText[route.outcome] : "Route not checked"}
          </strong>
          {route?.http && route.outcome !== "reached" && <code>HTTP {route.http}</code>}
        </div>
        {route && (
          <div className="ops-meta route-times">
            <span>Last attempt {when(route.attemptedAt)}</span>
            {route.lastSuccess !== null && <span>Last success {when(route.lastSuccess)}</span>}
          </div>
        )}
        <div className="ops-meta">
          {info.agent === "legacy" ? "Legacy agent" : "Agent " + info.agent}
          {info.agent === "disconnected" && info.lastSeen !== null && " · Last seen " + when(info.lastSeen)}
        </div>
        <div className="ops-meta">
          {tunnel
            ? tunnelText[tunnel.state] +
              " · " +
              when(tunnel.observedAt) +
              (fresh(tunnel.observedAt, now) ? "" : " · Stale")
            : "Tunnel not checked"}
        </div>
      </div>
      <div className="muted ops-meta">
        {info.agent === "disconnected"
          ? "Check kitshn status on the machine."
          : !scope
            ? "This agent has no route check. Update it or refresh its status."
            : route?.outcome === "unreachable"
              ? "Check the tunnel, then try this route again."
              : route?.outcome === "login"
                ? "Sign in again with the same account."
                : route?.outcome === "refused"
                  ? "Check this account’s machine access."
                  : route?.outcome === "lockdown"
                    ? "Ask the owner to review Lockdown."
                    : route?.outcome === "unavailable"
                      ? "The relay cannot check this route."
                      : route?.outcome === "reached" && !route.stale
                        ? "The Session endpoint answered. Commands still need permission."
                        : "Check from this browser without starting a Job."}
      </div>
    </section>
  );
}
