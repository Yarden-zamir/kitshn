import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Identity } from "../ask/identity.ts";
import type { IdentityState } from "../ask/use-identity.ts";
import { Button } from "../primitives/Button.tsx";
import { OtherMap, SharingClient, type Receipt } from "../ask/sharing-client.ts";
import type { RoomsSnapshot } from "./source.ts";
import type { ReadAccess } from "./sharing.ts";
import { whenVisible } from "../lib/visible.ts";

const empty: Receipt[] = [];
const none = () => empty;
const noop = () => () => {};
export const MapSharing = createContext<ReturnType<typeof useMapSharing>>(null);

/** After this long the page looks again at a change that it could not read. */
export const LOOK_AGAIN_MS = 3_000;
export function useMapSharing(
  connection: IdentityState | null,
  map: RoomsSnapshot | null,
  refresh: () => unknown,
  openInbox: () => void,
) {
  const login = connection?.state;
  const [version, reload] = useState(0);
  const client = useMemo(
    () => (login instanceof Identity ? new SharingClient(login, () => reload((n) => n + 1)) : null),
    [login],
  );
  const receipts = useSyncExternalStore(client?.subscribe ?? noop, client?.list ?? none);
  // Its person confirmed the change already, and kitshn takes it only if it still does exactly what they read. So it goes
  // on by itself once nothing is missing, one time. If a read fails before it goes out, the page looks again once soon and
  // later with each event. The Inbox always has its button.
  const sent = useRef(new Set<string>());
  const looked = useRef(new Set<string>());
  useEffect(() => {
    if (!client || !map) return;
    for (const { id, state } of receipts)
      if (state === "ready" && !sent.current.has(id)) {
        sent.current.add(id);
        void client.retry(id, map).then((went) => {
          if (went) return;
          sent.current.delete(id);
          if (looked.current.has(id)) return;
          looked.current.add(id);
          setTimeout(() => void client.status(id), LOOK_AGAIN_MS);
        });
      }
  }, [client, map, receipts]);
  // A verification may also be listed in the authenticated request inbox.
  const count = receipts.filter(
    (item) =>
      item.state !== "committed" &&
      item.state !== "stale" &&
      (!item.parent || !connection?.pending.includes(item.parent)),
  ).length;
  useEffect(() => {
    if (!client || !(login instanceof Identity)) return;
    const unseen = whenVisible(client.recover);
    const stop = login.subscribe(unseen.run);
    window.addEventListener("focus", client.recover);
    window.addEventListener("online", unseen.run);
    unseen.run();
    return () => {
      stop();
      unseen.cancel();
      window.removeEventListener("focus", client.recover);
      window.removeEventListener("online", unseen.run);
    };
  }, [client, login]);
  useEffect(() => {
    if (!client) return;
    const expires = receipts.flatMap((item) =>
      item.expires && item.expires > Date.now() ? [item.expires] : [],
    );
    if (!expires.length) return;
    const expiry = whenVisible(client.recover);
    const timer = setTimeout(expiry.run, Math.max(0, Math.min(...expires) - Date.now()));
    return () => {
      clearTimeout(timer);
      expiry.cancel();
    };
  }, [client, receipts]);
  useEffect(() => {
    if (version) void refresh();
  }, [version]);
  return connection && map ? { count, client, login, map, receipts, openInbox, refresh, version } : null;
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
  }, [client, login, map?.graph, attempt, runtime?.version]);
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

export function SharingReceipts() {
  const runtime = useContext(MapSharing);
  // The access list shows a change that was saved. Only one that still needs somebody belongs here.
  const receipts = (runtime?.receipts ?? []).flatMap(({ state, ...rest }) =>
    state === "committed" ? [] : [{ ...rest, state }],
  );
  if (!runtime?.client || !receipts.length) return null;
  const { client, map } = runtime;
  return (
    <section className="identity-stack sharing-receipts" aria-label="Sharing changes">
      <h3>Sharing changes</h3>
      {receipts.map(({ id, state, effects }) => (
        <div className="identity-row identity-stack" key={id}>
          <strong>Change {id.slice(0, 8)}</strong>
          {effects?.map((text, i) => (
            <p key={i}>{text}</p>
          ))}
          <p role="status">
            {
              {
                saving: "Saving…",
                checking: "Checking the result…",
                unknown: "Result unconfirmed. Check again before making another change.",
                waiting: "Waiting for the required responses. Review any requests below.",
                resume: "Your login renewed. Resume to check the remaining requirements.",
                ready: "Requirements met. Retry to apply the reviewed change.",
                stale: "This session cannot confirm the change. Check current access before starting again.",
              }[state]
            }
          </p>
          {(state === "resume" || state === "ready") && (
            <Button variant="primary" onClick={() => void client.retry(id, map)}>
              {state === "resume" ? "Resume review" : "Retry reviewed change"}
            </Button>
          )}
          {(state === "waiting" || state === "unknown" || state === "ready") && (
            <Button onClick={() => void client.status(id)}>Check result</Button>
          )}
          {state === "stale" && <Button onClick={() => client.dismiss(id)}>Dismiss</Button>}
        </div>
      ))}
    </section>
  );
}
