import { createContext, useContext, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { canonicalJson, targetKey, type Target } from "@kitshn/core/client";
import { Identity } from "../ask/identity.ts";
import { LoginOver } from "../ask/LoginOver.tsx";
import { loginOver, type IdentityState } from "../ask/use-identity.ts";
import { Button } from "../primitives/Button.tsx";
import { AccessAnswer, OtherMap, SharingClient } from "../ask/sharing-client.ts";
import type { RoomsSnapshot } from "./source.ts";
import type { ReadAccess } from "./sharing.ts";
import { TryAgain } from "../lib/try-again.ts";
import { whenVisible } from "../lib/visible.ts";

export const MapSharing = createContext<ReturnType<typeof useMapSharing>>(null);

export function useMapSharing(
  connection: IdentityState | null,
  map: RoomsSnapshot | null,
  /** Asks for a map that is newer than this one. Whether one comes. */
  nextMap: () => Promise<boolean>,
  openInbox: () => void,
) {
  const login = connection?.state;
  const client = useMemo(() => (login instanceof Identity ? new SharingClient(login) : null), [login]);
  return connection && map
    ? {
        client,
        login,
        trying: connection.trying,
        map,
        openInbox,
        nextMap,
        signIn: connection.signIn,
        signInAgain: connection.signInAgain,
      }
    : null;
}

/** The read of who has access to a Room or card. */
export const listOf = (target: Target) => ({
  _passive: true as const,
  ...(target.targetKind === "room" ? { roomId: target.targetId } : { cardId: target.targetId }),
});
function readBeside(read: ReadAccess, input: Parameters<ReadAccess>[0]) {
  let answer: ReturnType<ReadAccess> | null = read(input);
  // Whoever takes it hears what went wrong.
  answer.catch(() => {});
  return (asked: Parameters<ReadAccess>[0]) => {
    if (canonicalJson(asked) !== canonicalJson(input)) return null;
    const taken = answer;
    answer = null;
    return taken;
  };
}

/** A read went wrong, and the view that wanted it reads again by itself. */
export class ReadsAgain extends Error {}

/**
 * What kitshn says about the shares of this map. The map and its shares are shown as one pair, and a new map only brings the
 * next pair: until that is there, the last one stays, and nothing that somebody does over it ends. It asks for what it
 * misses: the same read again, or the next map if this one does not fit. It says that something failed only once no try is
 * left (`TryAgain`).
 */
export function useSharingSurface(read?: ReadAccess, target?: Target) {
  const runtime = useContext(MapSharing);
  const client = runtime?.client;
  const login = runtime?.login;
  const map = runtime?.map;
  const [attempt, reload] = useState(0);
  const [tries] = useState(() => new TryAgain());
  const [loaded, setLoaded] = useState<
    | {
        client: SharingClient;
        map: RoomsSnapshot;
        snapshot: Awaited<ReturnType<SharingClient["snapshot"]>>;
        signal: AbortSignal;
        /** The list of who has access, which was read beside this snapshot. It answers one read. */
        beside: ((input: Parameters<ReadAccess>[0]) => ReturnType<ReadAccess> | null) | null;
        /** Hears of a read of the view that went wrong. */
        missed: (error: unknown) => void;
        /** No try is left, or a person asked for one. The view over it is out of sight then, so nothing in it is lost. */
        wrong?: "again" | "failed";
      }
    | "failed"
  >();
  const mapNow = useEffectEvent(() => map);
  /** Reads the shares of the map of now. */
  const reads = useRef(() => {});
  // The login and the place own these reads. A new map ends none of them.
  useEffect(() => {
    if (!client || !(login instanceof Identity)) return;
    const controller = new AbortController();
    const { signal } = controller;
    let sequence = 0;
    /** The newest read that the view shows. */
    let shown = 0;
    let beside: ReturnType<typeof readBeside> | null = null;
    let besideMap: RoomsSnapshot["graph"] | null = null;
    const missed = (error: unknown) => {
      if (signal.aborted) return;
      const again = async () => {
        if (!(error instanceof OtherMap)) return load();
        // The new map reads again by itself.
        if (!(await runtime?.nextMap())) missed(error);
      };
      if (tries.failed(() => void again())) return;
      setLoaded((last) =>
        last && last !== "failed" && last.client === client ? { ...last, wrong: "failed" } : "failed",
      );
    };
    const load = async () => {
      const map = mapNow();
      if (!map) return;
      sequence += 1;
      const token = sequence;
      // Once for each map, however often something asks for the shares again.
      if (besideMap !== map.graph) beside = read && target ? readBeside(read, listOf(target)) : null;
      besideMap = map.graph;
      const list = beside;
      try {
        const snapshot = await client.snapshot(map, signal);
        // With changes faster than the answers, each answer still counts, unless a newer one was here first.
        if (signal.aborted || token < shown) return;
        shown = token;
        // With a list of who has access, all of it worked only once that list is there.
        if (read) tries.stop();
        else tries.worked();
        setLoaded({ client, map, snapshot, signal, beside: list, missed });
      } catch (error) {
        if (sequence === token) missed(error);
      }
    };
    const unseen = whenVisible(() => void load());
    const stop = login.subscribe(unseen.run);
    window.addEventListener("focus", load);
    reads.current = unseen.run;
    return () => {
      controller.abort();
      tries.stop();
      unseen.cancel();
      stop();
      window.removeEventListener("focus", load);
    };
  }, [client, login, attempt, target && targetKey(target)]);
  useEffect(() => {
    tries.stop();
    reads.current();
  }, [client, login, map?.graph, attempt, target && targetKey(target)]);
  const source =
    loaded && loaded !== "failed" && loaded.client === client && loaded.snapshot.viewer === map?.viewer
      ? loaded
      : null;
  const access = useMemo(() => {
    if (!source || !read) return read;
    const { missed } = source;
    const checked = source.client.access(
      async (input) => {
        const early = await source.beside?.(input);
        // It can be about another map than the shares, which were read since then.
        return early && early.revision === source.snapshot.revision ? early : read(input);
      },
      source.map,
      source.snapshot,
    );
    return async (input) => {
      try {
        const answer = await checked(input);
        tries.worked();
        return answer;
      } catch (error) {
        if (error instanceof AccessAnswer) throw error;
        missed(error);
        throw new ReadsAgain("The view reads this again", { cause: error });
      }
    };
  }, [source, read]);
  if (!runtime) return null;
  const failed =
    loaded === "failed" || source?.wrong === "failed" || (login !== "loading" && !client && !runtime.trying);
  const over = loginOver(runtime.login);
  const message = over ? (
    <LoginOver connection={{ state: runtime.login!, signIn: runtime.signIn }} />
  ) : failed ? (
    <div className="identity-stack">
      <p role="alert">Could not check sharing for this account.</p>
      {client ? (
        <Button
          onClick={() => {
            tries.worked();
            setLoaded((last) => (last && last !== "failed" ? { ...last, wrong: "again" } : undefined));
            void runtime.nextMap();
            reload((n) => n + 1);
          }}
        >
          Reload access
        </Button>
      ) : (
        <Button onClick={runtime.openInbox}>Reconnect in Inbox</Button>
      )}
    </div>
  ) : (
    <p role="status">Checking sharing…</p>
  );
  if (!source || !map || !(login instanceof Identity)) return { message, identity: null };
  return {
    message: failed ? message : null,
    refreshing: source.wrong !== undefined || failed,
    /** The map that these shares belong to. It can be older than the one of the page. */
    map: source.map,
    key: JSON.stringify([login.account.installation, map.viewer]),
    identity: source.client.editor(source.snapshot, source.signal),
    access,
  };
}
