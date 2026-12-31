import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { Identity } from "../ask/identity.ts";
import type { IdentityState } from "../ask/use-identity.ts";
import { Button } from "../primitives/Button.tsx";
import { OtherMap, SharingClient } from "../ask/sharing-client.ts";
import type { RoomsSnapshot } from "./source.ts";
import type { ReadAccess } from "./sharing.ts";
import { whenVisible } from "../lib/visible.ts";

export const MapSharing = createContext<ReturnType<typeof useMapSharing>>(null);

export function useMapSharing(
  connection: IdentityState | null,
  map: RoomsSnapshot | null,
  refresh: () => unknown,
  openInbox: () => void,
) {
  const login = connection?.state;
  const client = useMemo(() => (login instanceof Identity ? new SharingClient(login) : null), [login]);
  return connection && map
    ? { client, login, map, openInbox, refresh, signInAgain: connection.signInAgain }
    : null;
}

/** If no map that fits comes within this time, something is wrong, and the person can load it again. */
export const OTHER_MAP_MS = 5_000;
export function useSharingSurface(read?: ReadAccess) {
  const runtime = useContext(MapSharing);
  const client = runtime?.client;
  const login = runtime?.login;
  const map = runtime?.map;
  const [attempt, reload] = useState(0);
  const [loaded, setLoaded] = useState<
    | {
        client: SharingClient;
        map: RoomsSnapshot;
        snapshot: Awaited<ReturnType<SharingClient["snapshot"]>>;
        signal: AbortSignal;
        /** How a later check went wrong. The view over it stays as it is, out of sight, so nothing in it is lost. */
        wrong?: "other-map" | "failed";
      }
    | "failed"
  >();
  useEffect(() => {
    if (!client || !map || !(login instanceof Identity)) return;
    const controller = new AbortController();
    const { signal } = controller;
    let sequence = 0;
    let waits: ReturnType<typeof setTimeout> | undefined;
    const fails = () => {
      setLoaded((last) =>
        last && last !== "failed" && last.client === client ? { ...last, wrong: "failed" } : "failed",
      );
    };
    const load = async () => {
      sequence += 1;
      const token = sequence;
      const snapshot = await client
        .snapshot(map, signal)
        .catch((error: unknown) => (error instanceof OtherMap ? "other-map" : null));
      if (signal.aborted || sequence !== token) return;
      if (snapshot === "other-map") {
        // Right after a change of access kitshn has the new shares, and the map of this page comes a moment later.
        waits ??= setTimeout(fails, OTHER_MAP_MS);
        setLoaded((last) => (last && last !== "failed" && !last.wrong ? { ...last, wrong: snapshot } : last));
        return;
      }
      clearTimeout(waits);
      waits = undefined;
      if (snapshot) setLoaded({ client, map, snapshot, signal });
      else fails();
    };
    const unseen = whenVisible(() => void load());
    const stop = login.subscribe(unseen.run);
    window.addEventListener("focus", load);
    unseen.run();
    return () => {
      controller.abort();
      clearTimeout(waits);
      unseen.cancel();
      stop();
      window.removeEventListener("focus", load);
    };
  }, [client, login, map?.graph, attempt]);
  const source =
    loaded && loaded !== "failed" && loaded.client === client && loaded.snapshot.viewer === map?.viewer
      ? loaded
      : null;
  const access = useMemo(
    () => (source && read ? source.client.access(read, source.map, source.snapshot, source.signal) : read),
    [source, read],
  );
  if (!runtime) return null;
  const failed = loaded === "failed" || source?.wrong === "failed" || (login !== "loading" && !client);
  const message = failed ? (
    <div className="identity-stack">
      <p role="alert">Could not check sharing for this account.</p>
      {client ? (
        <Button
          onClick={() => {
            void runtime.refresh();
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
    refreshing:
      source.wrong !== undefined || failed || source.map.graph !== map.graph || source.signal.aborted,
    key: JSON.stringify([login.account.installation, map.viewer]),
    identity: source.client.editor(source.snapshot, source.signal),
    access,
  };
}
