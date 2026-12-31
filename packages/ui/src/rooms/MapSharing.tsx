import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Identity } from "../ask/identity.ts";
import type { IdentityState } from "../ask/use-identity.ts";
import { Button } from "../primitives/Button.tsx";
import { OtherMap, SharingClient, type Receipt } from "../ask/sharing-client.ts";
import type { RoomsSnapshot } from "./source.ts";
import { AccessAnswer, type ReadAccess } from "./sharing.ts";
import { TryAgain } from "../lib/try-again.ts";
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
  /** Asks for a map that is newer than this one. Whether one comes. */
  nextMap: () => Promise<boolean>,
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
  return connection && map
    ? { count, client, login, trying: connection.trying, map, receipts, openInbox, nextMap, version }
    : null;
}

/** A read went wrong, and the view that wanted it reads again by itself. */
export class ReadsAgain extends Error {}

/**
 * What kitshn says about the shares of this map. It asks for what it misses: the same read again, or the next map if this
 * one does not fit. It says that something failed only once no try is left (`TryAgain`).
 */
export function useSharingSurface(read?: ReadAccess) {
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
        /** Hears of a read of the view that went wrong. */
        missed: (error: unknown) => void;
        /** A later check went wrong. The view over it stays as it is, out of sight, so nothing in it is lost. */
        wrong?: "again" | "failed";
      }
    | "failed"
  >();
  useEffect(() => {
    if (!client || !map || !(login instanceof Identity)) return;
    const controller = new AbortController();
    const { signal } = controller;
    let sequence = 0;
    const missed = (error: unknown) => {
      if (signal.aborted) return;
      const again = async () => {
        if (!(error instanceof OtherMap)) return load();
        // The new map starts this effect again.
        if (!(await runtime.nextMap())) missed(error);
      };
      const wrong = tries.failed(() => void again()) ? "again" : "failed";
      setLoaded((last) =>
        last && last !== "failed" && last.client === client
          ? { ...last, wrong }
          : wrong === "failed"
            ? wrong
            : undefined,
      );
    };
    const load = async () => {
      sequence += 1;
      const token = sequence;
      try {
        const snapshot = await client.snapshot(map, signal);
        if (signal.aborted || sequence !== token) return;
        // With a list of who has access, all of it worked only once that list is there.
        if (read) tries.stop();
        else tries.worked();
        setLoaded({ client, map, snapshot, signal, missed });
      } catch (error) {
        if (sequence === token) missed(error);
      }
    };
    const unseen = whenVisible(() => void load());
    const stop = login.subscribe(unseen.run);
    window.addEventListener("focus", load);
    unseen.run();
    return () => {
      controller.abort();
      tries.stop();
      unseen.cancel();
      stop();
      window.removeEventListener("focus", load);
    };
  }, [client, login, map?.graph, attempt, runtime?.version]);
  const source =
    loaded && loaded !== "failed" && loaded.client === client && loaded.snapshot.viewer === map?.viewer
      ? loaded
      : null;
  const access = useMemo(() => {
    if (!source || !read) return read;
    const { signal, missed } = source;
    const checked = source.client.access(read, source.map, source.snapshot, signal);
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
  const message = failed ? (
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
