import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  FRESH_MS,
  RouteEvidence,
  fresh,
  routeText,
  tunnelText,
  type MachineConnection,
  type RouteScope,
  type CardId,
  type RouteObservation,
  type RouteResult,
  isMachineCard,
  type Graph,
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
  check: () => Promise<void>;
};
function clientMemory(viewer: string | undefined, source: RoomsSource) {
  return { viewer, source, routes: new RouteEvidence(), last: new Map<string, RouteScope>() };
}
// A tunnel sample or expiry must not refresh every map tile.
type Badge = Pick<Detail, "dot" | "label">;
function tileStore() {
  const values = new Map<CardId, Badge>();
  const listeners = new Map<CardId, Set<() => void>>();
  return {
    get: (id: CardId) => values.get(id),
    subscribe(id: CardId, notify: () => void) {
      const group = listeners.get(id) ?? new Set();
      listeners.set(id, group);
      group.add(notify);
      return () => {
        group.delete(notify);
        if (!group.size) listeners.delete(id);
      };
    },
    publish(ids: Iterable<CardId>, detail: (id: CardId) => Badge | null | undefined) {
      for (const id of new Set([...values.keys(), ...ids])) {
        const next = detail(id),
          old = values.get(id);
        if (next?.label === old?.label && next?.dot === old?.dot) continue;
        if (next) values.set(id, { label: next.label, dot: next.dot });
        else values.delete(id);
        listeners.get(id)?.forEach((notify) => notify());
      }
    },
  };
}
const Tiles = createContext(tileStore());
/** The same badges for the tiles of a view, from the state that it got. A tile hears only of its own machine. */
export function MachineBadges({
  badges,
  children,
}: {
  readonly badges: ReadonlyMap<CardId, Badge>;
  readonly children: ReactNode;
}) {
  const [tiles] = useState(() => {
    const store = tileStore();
    store.publish(badges.keys(), (id) => badges.get(id));
    return store;
  });
  useLayoutEffect(() => tiles.publish(badges.keys(), (id) => badges.get(id)), [tiles, badges]);
  return <Tiles.Provider value={tiles}>{children}</Tiles.Provider>;
}
export function useMachineBadge(id: CardId | null) {
  const tiles = useContext(Tiles);
  return useSyncExternalStore(
    (notify) => (id ? tiles.subscribe(id, notify) : () => {}),
    () => (id ? tiles.get(id) : undefined),
  );
}
/** The same for every machine at once, for a view that gets them as data. The same map until one of them changes. */
export function useMachineBadges(graph: Pick<Graph, "cards">): ReadonlyMap<CardId, Badge> {
  const tiles = useContext(Tiles);
  const ids = useMemo(() => [...graph.cards.values()].filter(isMachineCard).map((card) => card.id), [graph]);
  const subscribe = useCallback(
    (notify: () => void) => {
      const ends = ids.map((id) => tiles.subscribe(id, notify));
      return () => ends.forEach((end) => end());
    },
    [ids, tiles],
  );
  const now = useSyncExternalStore(subscribe, () => JSON.stringify(ids.map((id) => [id, tiles.get(id)])));
  return useMemo(
    () =>
      new Map(
        (JSON.parse(now) as [CardId, Badge | null][]).flatMap(([id, badge]) => (badge ? [[id, badge]] : [])),
      ),
    [now],
  );
}
export const PreviewViewer = createContext<string | undefined>(undefined);
const Context = createContext<(id: CardId) => Detail | null>(() => null);
export const useConnections = () => useContext(Context);
export function useConnection(id: CardId) {
  return useContext(Context)(id);
}

function matchesRoute(snapshot: RoomsSnapshot | null, target: RouteScope) {
  return (
    snapshot?.viewer === target.viewer &&
    snapshot.connections?.[target.machine]?.generation === target.generation &&
    location.origin === target.destination
  );
}
function scopeFor(snapshot: RoomsSnapshot, id: CardId): RouteScope | null {
  const generation = snapshot.connections?.[id]?.generation;
  if (!generation) return null;
  return {
    machine: id,
    viewer: snapshot.viewer,
    generation,
    operation: "session",
    route: "browser-relay",
    destination: location.origin,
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
  refresh: () => Promise<RoomsSnapshot | "login" | undefined>;
  live: boolean;
  children: ReactNode;
}) {
  // RouteEvidence updates in place. Two events in the same millisecond must both refresh consumers.
  "use no memo";
  const [version, update] = useReducer((previous: number) => previous + 1, 0);
  const now = Date.now();
  const cache = useMemo(() => clientMemory(snapshot?.viewer, source), [source, snapshot?.viewer]);
  const tiles = useMemo(tileStore, [cache]);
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
    return watchSessions((machine, operation) => {
      const scope = current.current && scopeFor(current.current, machine as CardId);
      if (!scope) return;
      const target = { ...scope, operation };
      const finish = cache.routes.begin(target);
      let ready = false;
      return (result) => {
        if (!matchesRoute(current.current, target)) return;
        const record = ready ? cache.routes.begin(target) : finish;
        ready = result.outcome === "reached";
        if (record(result) && operation === "session") {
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
    const previous = info.checkAllowed !== false && last?.viewer === snapshot.viewer ? last : undefined;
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
      waiting: !!scope && cache.routes.retryAt(scope) > now,
      check: async () => {
        const latest = await refresh();
        if (!latest) return;
        if (latest === "login") {
          if (scope && matchesRoute(current.current, scope)) {
            cache.routes.begin(scope)({ outcome: "login", http: 401 });
            cache.last.set(id, scope);
            update();
          }
          return;
        }
        if (latest.viewer !== snapshot.viewer) return;
        const target = scopeFor(latest, id);
        if (!target || !source.checkRoute) return;
        const request = source.checkRoute;
        const matches = () => matchesRoute(current.current, target);
        await cache.routes.check(
          target,
          async (): Promise<RouteResult> => {
            if (latest.pauseMode === "lockdown") return { outcome: "lockdown" };
            return request(target);
          },
          matches,
        );
        if (matches() && cache.routes.read(target)) cache.last.set(id, target);
        update();
      },
    };
  }
  useLayoutEffect(() => tiles.publish(Object.keys(snapshot?.connections ?? {}) as CardId[], detail));
  return (
    <Tiles.Provider value={tiles}>
      <PreviewViewer.Provider value={snapshot?.viewer}>
        <Context.Provider value={detail}>{children}</Context.Provider>
      </PreviewViewer.Provider>
    </Tiles.Provider>
  );
}

const when = (at: number) => {
  const time = new Date(at);
  return time.toDateString() === new Date().toDateString()
    ? time.toLocaleTimeString([], { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : time.toLocaleString();
};
function guidance({ info, scope, observation: route }: Detail) {
  if (info.agent === "disconnected") return "Check kitshn status on the machine.";
  if (info.checkAllowed === false) return "Access required. Check this account’s machine access.";
  if (!scope) return "This agent has no route check. Update it or refresh its status.";
  if (!route || route.stale) return "Check from this browser without starting a Job.";
  switch (route.outcome) {
    case "unreachable":
      return "Check the tunnel, then try this route again.";
    case "login":
      return "Sign in again with the same account.";
    case "refused":
      return "Check this account’s machine access.";
    case "lockdown":
      return "Ask the owner to review Lockdown.";
    case "unavailable":
      return route.http === 302
        ? "Ask the owner to check the relay’s Access settings."
        : "The relay cannot check this route.";
    case "unknown":
      return "No confirmed reply. Check again before continuing.";
    case "reached":
      return "The Session endpoint answered. Commands still need permission.";
  }
}
export function ConnectionDetails({ id }: { id: CardId }) {
  const detail = useConnection(id);
  const [busy, setBusy] = useState(false);
  if (!detail) return null;
  const { info, observation: route, now, waiting, check } = detail;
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
      <div className="muted ops-meta">{guidance(detail)}</div>
    </section>
  );
}
